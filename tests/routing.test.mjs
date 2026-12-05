import {test} from 'node:test';
import assert from 'node:assert/strict';
import {routeOnGraph,walkable,walkCost,peaksAlong,describeTrack} from '../public/routing.js';
import {polygonArea,validateDocument,validateMarkup} from '../lib/geo.mjs';
const nodes=[{id:1,lat:37,lon:-119},{id:2,lat:37.001,lon:-119},{id:3,lat:37.001,lon:-118.999},{id:4,lat:37,lon:-118.999}].map(n=>({...n,type:'node'}));
const graph={elements:[...nodes,{type:'way',id:5,nodes:[1,2,3,4],tags:{highway:'path',name:'Bending trail'}},{type:'way',id:6,nodes:[1,4],tags:{highway:'service',access:'private'}}]};
test('snapping follows the trail bend instead of a straight or private shortcut',()=>{const r=routeOnGraph(graph,{lat:37,lng:-119},{lat:37,lng:-118.999});assert.equal(r.points.length,4);assert.ok(r.distance>300);assert.equal(r.points[1].lat,37.001);});
test('edge projection supports two endpoints inside the same segment in either direction',()=>{const a={lat:37.0002,lng:-119.00001},b={lat:37.0008,lng:-119.00001};const forward=routeOnGraph(graph,a,b),back=routeOnGraph(graph,b,a);assert.equal(forward.points.length,2);assert.ok(forward.distance<70);assert.ok(Math.abs(forward.distance-back.distance)<.01);assert.ok(forward.snapped[0].offset<2);});
test('gaps and far points fail explicitly',()=>{assert.throws(()=>routeOnGraph(graph,{lat:38,lng:-119},{lat:37,lng:-119}),/within/);const disconnected={elements:[...nodes,{type:'way',nodes:[1,2],tags:{highway:'path'}},{type:'way',nodes:[3,4],tags:{highway:'path'}}]};assert.throws(()=>routeOnGraph(disconnected,{lat:37,lng:-119},{lat:37,lng:-118.999}),/disconnected/);});
test('foot restrictions override general access; ordinary road one-way does not restrict walkers',()=>{assert.equal(walkable({highway:'path',foot:'no'}),false);assert.equal(walkable({highway:'path',access:'private'}),false);assert.equal(walkable({highway:'path',access:'private',foot:'designated'}),true);const g={elements:[...nodes,{type:'way',nodes:[1,2],tags:{highway:'footway',oneway:'yes'}}]};assert.doesNotThrow(()=>routeOnGraph(g,{lat:37.001,lng:-119},{lat:37,lng:-119}));g.elements.at(-1).tags['oneway:foot']='yes';assert.throws(()=>routeOnGraph(g,{lat:37.001,lng:-119},{lat:37,lng:-119}),/disconnected/);});
test('markup measurements and metadata round trip',()=>{const points=[{lat:0,lng:0},{lat:0,lng:.001},{lat:.001,lng:.001},{lat:.001,lng:0}];const area=validateMarkup({name:'Camp boundary',type:'area',points,folder:'Trips',notes:'Creek side',color:'#345678'});assert.ok(area.area>12000&&area.area<13000);assert.equal(area.folder,'Trips');assert.ok(polygonArea(points)>0);assert.throws(()=>validateMarkup({name:'bad',type:'waypoint',points:[]}),/geometry/);const route=validateDocument({name:'test',points:points.slice(0,2),notes:'keep',folder:'Plans'});assert.equal(route.notes,'keep');});

test('out & back: the flag round-trips on routes only and counts as an unsaved change',async()=>{
  const {hasUnsavedChanges,editableState}=await import('../public/route-edit.js');
  const pts=[{lat:37,lng:-119},{lat:37.001,lng:-119},{lat:37,lng:-119}];
  assert.equal(validateDocument({name:'R',points:pts,outAndBack:true}).outAndBack,true);
  assert.equal('outAndBack' in validateDocument({name:'R',points:pts,outAndBack:'yes'}),false);
  assert.equal('outAndBack' in validateDocument({name:'A',points:pts,outAndBack:true,startedAt:'2026-01-01T00:00:00Z',endedAt:'2026-01-01T01:00:00Z'},true),false);
  const saved={name:'R',points:pts,checkpoints:[]};
  assert.equal(hasUnsavedChanges({...saved,outAndBack:false},saved),false);
  assert.equal(hasUnsavedChanges({...saved,outAndBack:true},saved),true);
  assert.equal(editableState({...saved,outAndBack:true}).outAndBack,true);
});
test('routes report the named trails they follow, for naming; saved routes keep well-formed trail lists',()=>{
  const r=routeOnGraph(graph,{lat:37,lng:-119},{lat:37,lng:-118.999});
  assert.equal(r.trails.length,1);assert.equal(r.trails[0].name,'Bending trail');assert.ok(r.trails[0].m>300);
  const unnamed={elements:[...nodes,{type:'way',nodes:[1,2,3,4],tags:{highway:'path'}}]};assert.deepEqual(routeOnGraph(unnamed,{lat:37,lng:-119},{lat:37,lng:-118.999}).trails,[],'a plain path type is not a trail name');
  const pts=[{lat:37,lng:-119},{lat:37.001,lng:-119}],doc=n=>({name:'R',points:pts,routing:{anchors:pts,legs:[{mode:'snap',points:pts,trails:n}]}});
  assert.deepEqual(validateDocument(doc([{name:'Mist Trail',m:120.4}])).routing.legs[0].trails,[{name:'Mist Trail',m:120}]);
  assert.equal(validateDocument(doc([{name:'',m:1}])).routing.legs[0].trails,undefined,'a malformed list is dropped, not refused');
});
test('summits on or near a line are found in order; a recorded track is matched to the named trail it follows',()=>{
  const withPeak={elements:[...graph.elements,{type:'node',id:9,lat:37.00105,lon:-118.9995,tags:{natural:'peak',name:'Bend Peak',ele:'2100'}},{type:'node',id:10,lat:37.01,lon:-119.01,tags:{natural:'peak',name:'Far Peak'}}]};
  const r=routeOnGraph(withPeak,{lat:37,lng:-119},{lat:37,lng:-118.999});assert.deepEqual(r.peaks,[{name:'Bend Peak',ele:2100}]);
  const track=[{lat:37,lng:-119},{lat:37.0005,lng:-119.00001},{lat:37.001,lng:-119},{lat:37.001,lng:-118.9995},{lat:37.001,lng:-118.999},{lat:37,lng:-118.999}];
  const seen=describeTrack(withPeak,track);assert.equal(seen.trails[0].name,'Bending trail');assert.ok(seen.trails[0].m>250);assert.deepEqual(seen.peaks.map(p=>p.name),['Bend Peak']);
  assert.deepEqual(peaksAlong(withPeak,[{lat:36,lng:-119},{lat:36.001,lng:-119}]),[]);
});
test('a road whose sidewalk is mapped separately sends the route along that sidewalk',()=>{
  // Road straight along lat 37 from node 11 to 14; its sidewalk runs 8 m to the side and joins at both ends.
  const el=[{id:11,lat:37,lon:-119},{id:14,lat:37,lon:-118.995},{id:12,lat:37.00007,lon:-118.9999},{id:13,lat:37.00007,lon:-118.9951}].map(n=>({...n,type:'node'}));
  const road=tags=>({elements:[...el,{type:'way',id:20,nodes:[11,14],tags:{highway:'residential',...tags}},{type:'way',id:21,nodes:[11,12,13,14],tags:{highway:'footway',footway:'sidewalk'}}]});
  const via=g=>routeOnGraph(g,{lat:37,lng:-119},{lat:37,lng:-118.995}).points.length;
  assert.equal(via(road({sidewalk:'separate'})),4);assert.equal(via(road({'sidewalk:both':'separate'})),4);
  assert.equal(walkCost({highway:'footway',footway:'sidewalk'}),1);
  assert.ok(walkCost({highway:'residential',sidewalk:'both'})<walkCost({highway:'residential'}));
  assert.ok(walkCost({highway:'primary',sidewalk:'no'})>walkCost({highway:'primary'}));});

test('review hardening: exact one-way endpoints, one-sided sidewalks and directional foot access',()=>{
  const n=(id,lat,lng)=>({type:'node',id,lat,lon:lng});
  // A one-way footpath from node 1 east, and a two-way path from node 1 north. Starting exactly at node 1 and going
  // north must work whichever way is listed first.
  const ns=[n(1,32.75,-117.2),n(2,32.75,-117.199),n(3,32.7504,-117.2)];
  const oneway={type:'way',id:10,nodes:[1,2],tags:{highway:'footway','oneway:foot':'yes'}},north={type:'way',id:11,nodes:[1,3],tags:{highway:'footway'}};
  for(const ways of [[oneway,north],[north,oneway]])assert.ok(routeOnGraph({elements:[...ns,...ways]},{lat:32.75,lng:-117.2},{lat:32.7504,lng:-117.2}).distance>40);
  // A sidewalk drawn on one side keeps the road cheap even if the other side is mapped separately.
  assert.equal(walkCost({highway:'primary','sidewalk:right':'yes','sidewalk:left':'separate'}),walkCost({highway:'primary','sidewalk:right':'yes'}));
  assert.equal(walkCost({highway:'primary',sidewalk:'separate'}),5);
  // foot:backward=no forbids walking a way against its direction; both directions closed means not walkable.
  const way={type:'way',id:12,nodes:[1,2],tags:{highway:'footway','foot:backward':'no'}};
  assert.ok(routeOnGraph({elements:[...ns,way]},{lat:32.75,lng:-117.2},{lat:32.75,lng:-117.199}).distance>80);
  assert.throws(()=>routeOnGraph({elements:[...ns,way]},{lat:32.75,lng:-117.199},{lat:32.75,lng:-117.2}),/disconnected/);
  assert.equal(walkable({highway:'footway','foot:forward':'no','foot:backward':'no'}),false);});

test('review follow-ups: exact endpoints on one-way ways that run the other way, and contradictory foot tags',()=>{
  const n=(id,lat,lng)=>({type:'node',id,lat,lon:lng});const ns=[n(1,32.75,-117.2),n(2,32.75,-117.199),n(3,32.7504,-117.2)];
  // Walkable only from node 2 to node 1 (oneway:foot=-1). Ending exactly at node 1 from the north, and starting exactly
  // at node 1 heading north, must work whichever way is listed first.
  const back={type:'way',id:10,nodes:[1,2],tags:{highway:'footway','oneway:foot':'-1'}},north={type:'way',id:11,nodes:[1,3],tags:{highway:'footway'}};
  for(const ways of [[back,north],[north,back]]){
    assert.ok(routeOnGraph({elements:[...ns,...ways]},{lat:32.7504,lng:-117.2},{lat:32.75,lng:-117.2}).distance>40,'end at node 1');
    assert.ok(routeOnGraph({elements:[...ns,...ways]},{lat:32.75,lng:-117.2},{lat:32.7504,lng:-117.2}).distance>40,'start at node 1');}
  const ow={type:'way',id:10,nodes:[1,2],tags:{highway:'footway','oneway:foot':'yes'},};
  assert.ok(routeOnGraph({elements:[...ns,ow,north]},{lat:32.7504,lng:-117.2},{lat:32.75,lng:-117.199}).distance>100,'end at the far node of a forward one-way');
  // oneway:foot=-1 with foot:backward=no closes both directions.
  assert.equal(walkable({highway:'footway','oneway:foot':'-1','foot:backward':'no'}),false);
  assert.equal(walkable({highway:'footway','oneway:foot':'yes','foot:forward':'no'}),false);
  assert.equal(walkable({highway:'footway','oneway:foot':'yes','foot:backward':'no'}),true);});
