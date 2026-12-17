import test from 'node:test';
import assert from 'node:assert/strict';
import {withTracks} from '../lib/tracks.mjs';
import {routeOnGraph} from '../public/routing.js';

// About 9 m per 0.0001° of longitude at 37° N. Each network is a few ways along lat 37 (and a cross street).
const box={south:36.99,north:37.01,west:-119.01,east:-118.97};
const net=(ways,nodeTags={})=>{const nodes=new Map(),elements=[];let wid=1;
  for(const {pts,tags} of ways){const ids=pts.map(([lat,lng])=>{const k=lat+','+lng;if(!nodes.has(k))nodes.set(k,{type:'node',id:nodes.size+1,lat,lon:lng,...(nodeTags[k]?{tags:nodeTags[k]}:{})});return nodes.get(k).id;});elements.push({type:'way',id:wid++,nodes:ids,tags});}
  return {elements:[...nodes.values(),...elements]};};
const hike=(from,to,lat=37.00002)=>({points:Array.from({length:Math.round((to-from)/.00005)+1},(_,i)=>({lat,lng:+(from+i*.00005).toFixed(6)}))});
const route=(network,tracks,a,b)=>{const {network:merged}=withTracks(network,tracks,box);try{return routeOnGraph(merged,{lat:37,lng:a},{lat:37,lng:b},{maxSnap:1500});}catch{return null;}};

test('a hike follows an unmapped stretch between mapped trails',()=>{
  const n=net([{pts:[[37,-119.006],[37,-119.004]],tags:{highway:'path'}},{pts:[[37,-118.996],[37,-118.994]],tags:{highway:'path'}}]);
  const r=route(n,[hike(-119.004,-118.996)],-119.006,-118.994);
  assert.ok(r&&r.distance<1200,'the walked stretch joins the two trails');
});

test('a hike along a private track does not open it for routing',()=>{
  const n=net([{pts:[[37,-119.006],[37,-119.004]],tags:{highway:'path'}},
    {pts:[[37,-119.004],[37,-118.996]],tags:{highway:'track',access:'private'}},
    {pts:[[37,-118.996],[37,-118.994]],tags:{highway:'path'}}]);
  assert.equal(route(n,[hike(-119.004,-118.996)],-119.006,-118.994),null,'the private stretch stays closed');
  // The same hike where the track is open is followed.
  const open=net([{pts:[[37,-119.006],[37,-119.004]],tags:{highway:'path'}},{pts:[[37,-119.004],[37,-118.996]],tags:{highway:'track'}},{pts:[[37,-118.996],[37,-118.994]],tags:{highway:'path'}}]);
  assert.ok(route(open,[hike(-119.004,-118.996)],-119.006,-118.994));
});

test('a hike that only crosses a closed road still connects',()=>{
  const n=net([{pts:[[37,-119.006],[37,-119.004]],tags:{highway:'path'}},{pts:[[37,-118.996],[37,-118.994]],tags:{highway:'path'}},
    {pts:[[36.995,-119],[37.005,-119]],tags:{highway:'service',access:'private'}}]);
  const r=route(n,[hike(-119.004,-118.996)],-119.006,-118.994);
  assert.ok(r&&r.distance<1200,'a crossing is not a stretch along the closed road');
});

test('a hike through a closed gate does not open the gate',()=>{
  const n=net([{pts:[[37,-119.006],[37,-119],[37,-118.994]],tags:{highway:'path'}}],{'37,-119':{barrier:'gate',access:'private'}});
  assert.equal(route(n,[hike(-119.004,-118.996)],-119.006,-118.994),null,'the gate stays closed');
});

test('a hike lying along a mapped trail keeps that trail connected',()=>{
  // Hike points past the trail's ends all project onto its end nodes: they must not cut the trail into pieces.
  const n=net([{pts:[[37,-119.004],[37,-118.996]],tags:{highway:'path'}}]);
  const r=route(n,[hike(-119.006,-118.994)],-119.004,-118.996);
  assert.ok(r&&Math.abs(r.distance-711)<20,'routes straight along the trail');
});
