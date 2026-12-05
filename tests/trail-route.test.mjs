import test from 'node:test';
import assert from 'node:assert/strict';
import {boxTiles,routeQuery,trailRoute} from '../lib/trail-route.mjs';

const line=(id,name,coords)=>({type:'Feature',id,properties:{name},geometry:{type:'LineString',coordinates:coords}});

test('a trail extent is read in tiles the trail service accepts, and a huge one is refused',()=>{
  const tiles=boxTiles({s:36.45,w:-118.75,n:36.6,e:-118.37});
  assert.equal(tiles.length,2);
  for(const t of tiles)assert.ok(t.n-t.s<=.35&&t.e-t.w<=.35);
  assert.equal(tiles[0].w,-118.75);assert.equal(tiles.at(-1).e,-118.37);
  assert.equal(boxTiles({s:30,w:-120,n:40,e:-110}),null);
  const q=routeQuery(new URLSearchParams({name:' High Sierra Trail ',s:36.45,w:-118.75,n:36.6,e:-118.37}));
  assert.equal(q.name,'High Sierra Trail');assert.equal(q.tiles.length,2);
  for(const bad of [{name:'',s:1,w:1,n:2,e:2},{name:'x',s:2,w:1,n:1,e:2},{name:'<b>',s:1,w:1,n:2,e:2},{name:'x',s:30,w:-120,n:40,e:-110}])
    assert.throws(()=>routeQuery(new URLSearchParams(bad)));
});

test('only the named pieces, each once; trailheads are the farthest-apart loose ends',()=>{
  const a=line(1,'High Sierra Trail',[[-118.75,36.55],[-118.70,36.54]]),b=line(2,'High Sierra Trail',[[-118.70,36.54],[-118.60,36.50]]);
  const spur=line(3,'high sierra trail',[[-118.65,36.52],[-118.65,36.56]]),other=line(4,'Crescent Meadow Loop',[[-118.75,36.55],[-118.74,36.56]]);
  // b crosses two tiles: it comes back twice.
  const {lines,ends}=trailRoute([{features:[a,b,other]},{features:[b,spur]}],'High  Sierra Trail');
  assert.equal(lines.length,3);
  assert.deepEqual(ends,[{lat:36.55,lng:-118.75},{lat:36.5,lng:-118.6}]);
  assert.deepEqual(trailRoute([{features:[other]}],'High Sierra Trail'),{lines:[],ends:[]});
  // A loop has no loose end.
  const loop=line(5,'Lake Loop',[[0,0],[0.01,0],[0.01,0.01],[0,0]]);
  assert.deepEqual(trailRoute([{features:[loop]}],'Lake Loop').ends,[]);
});

test('a trail joined into one path from end to end: through junctions, past a spur, across a mapping gap',async()=>{
  const {trailPath}=await import('../lib/trail-route.mjs');
  // a → b reversed, a spur off b's middle, then a 300 m gap to c.
  const a=[[-118.75,36.55],[-118.74,36.55],[-118.73,36.55]],b=[[-118.71,36.55],[-118.72,36.55],[-118.73,36.55]];
  const spur=[[-118.72,36.55],[-118.72,36.56]],c=[[-118.7066,36.55],[-118.70,36.55]];
  const p=trailPath([a,b,spur,c],[-118.75,36.55],[-118.70,36.55]);
  assert.deepEqual(p[0],[-118.75,36.55]);assert.deepEqual(p.at(-1),[-118.70,36.55]);
  assert.ok(!p.some(q=>q[1]>36.55),'never walks the spur');
  for(let i=1;i<p.length;i++)assert.ok(p[i][0]>p[i-1][0],'always heading east');
  assert.equal(trailPath([a,[[-118.6,36.55],[-118.59,36.55]]],[-118.75,36.55],[-118.59,36.55]),null,'too far apart to join');
  // Where the named trail breaks because it runs on a section named after another trail (High Sierra Trail on the John
  // Muir Trail): the path follows that trail, even though it bends, instead of cutting straight across.
  const west=[[-118.75,36.55],[-118.74,36.55]],east=[[-118.73,36.55],[-118.72,36.55]];
  const jmt=[[-118.74,36.55],[-118.7375,36.553],[-118.735,36.554],[-118.7325,36.553],[-118.73,36.55]];
  const via=trailPath([west,east],[-118.75,36.55],[-118.72,36.55],[jmt]);
  assert.deepEqual(via.gaps,[],'no straight gap: the other trail joins them');
  assert.ok(via.some(q=>q[1]>36.552),'walks the other trail');
  const {path:joined,gaps:none}=trailRoute([{features:[line(1,'HST',west),line(2,'HST',east),line(3,'John Muir Trail',jmt),line(4,'Far',[[-118.0,36.0],[-118.01,36.0]])]}],'HST');
  assert.deepEqual(none,[]);assert.ok(joined.some(q=>q[1]>36.552));
  assert.deepEqual(p.gaps.map(i=>p[i]),[[-118.7066,36.55]],'the gap is marked where it lands');
  const {path,gaps}=trailRoute([{features:[line(1,'T',a),line(2,'T',b)]}],'T');
  assert.equal(path.length,5);assert.deepEqual(gaps,[]);
});

test('an editable copy of a trail: few points, trail legs snapped, a mapped gap drawn by hand',async()=>{
  const {routingFromTrail,flatten}=await import('../public/route-edit.js');
  const pts=[];for(let i=0;i<=800;i++)pts.push({lat:36.55,lng:-118.75+i*0.001});// ~72 km in ~90 m steps
  pts.push({lat:36.55,lng:-117.94});// then a ~1 km gap
  pts.push({lat:36.55,lng:-117.939});
  const r=routingFromTrail(pts,{gaps:[801]});
  assert.deepEqual(flatten(r),pts,'the trail itself, every point');
  assert.equal(r.anchors.length,r.legs.length+1);
  assert.deepEqual(r.legs.map(l=>l.mode),['snap','snap','snap','snap','snap','snap','point','snap']);
  assert.equal(r.legs[6].points.length,2,'the gap is one straight step');
  // A short trail: just its two ends. A long straight step that is trail (not a gap) stays trail.
  const short=[{lat:36.55,lng:-118.75},{lat:36.55,lng:-118.74},{lat:36.55,lng:-118.73}];
  const s=routingFromTrail(short);assert.deepEqual(s.legs.map(l=>l.mode),['snap']);assert.equal(s.anchors.length,2);
  assert.equal(routingFromTrail([pts[0]]),null);
});
