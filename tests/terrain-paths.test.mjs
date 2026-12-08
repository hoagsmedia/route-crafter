import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {compactPaths,terrainPaths,watchGridCache} from '../lib/terrain-paths.mjs';
import {distance} from '../public/geo.js';

const fixture=JSON.parse(readFileSync(new URL('./fixtures/network.json',import.meta.url)));
const box={south:37,west:-119,north:37.001,east:-118.999};
const node=(id,lat,lon)=>({type:'node',id,lat,lon});
const way=(highway,nodes,tags={})=>({type:'way',tags:{highway,...tags},nodes});

test('walkable streets and trails use the compact Watch format',()=>{
  const nodes=fixture.elements.filter(e=>e.type==='node');
  const streets=['residential','service','unclassified','tertiary','secondary','primary','living_street','pedestrian'];
  const trails=['path','steps','track','cycleway','footway','bridleway'];
  const lines=compactPaths([...nodes,...[...streets,...trails,'motorway'].map(h=>way(h,[1,2])),way('footway',[2,3],{foot:'no'})],box);
  assert.deepEqual(lines.map(l=>l.k),[...streets.map(()=>0),...trails.map(()=>1)]);
  assert.ok(lines.every(l=>JSON.stringify(l.p)==='[37,-119,37.001,-119]'));
});

test('clip through crossings, split at missing nodes and excursions, then simplify and round',()=>{
  const box={south:10,west:2,north:11,east:3};
  const nodes=[node(1,10.5,1),node(2,10.500001,2.5),node(3,10.5,4),node(4,10.75,2.5),node(5,10.750009,2.6)];
  const lines=compactPaths([...nodes,way('residential',[1,2,3,4,999,4,5])],box);
  assert.deepEqual(lines.map(l=>l.p),[[10.5,2,10.5,3],[10.66667,3,10.75,2.5],[10.75,2.5,10.75001,2.6]]);
});

test('the point budget drops service roads first, then shorter pieces',()=>{
  const nodes=fixture.elements.filter(e=>e.type==='node');
  const elements=[...nodes,way('service',[1,2,3]),way('footway',[2,3]),way('residential',[1,2])];
  assert.deepEqual(compactPaths(elements,box,4).map(l=>l.k),[0,1]);
  assert.deepEqual(compactPaths(elements,box,2),[{k:0,p:[37,-119,37.001,-119]}]);
});

test('the default payload stops at 20,000 points',()=>{
  const nodes=fixture.elements.filter(e=>e.type==='node');
  const ways=Array.from({length:10001},()=>way('residential',[1,2]));
  const lines=compactPaths([...nodes,...ways,way('service',[1,2,3,4])],box);
  assert.equal(lines.reduce((n,l)=>n+l.p.length/2,0),20000);
  assert.ok(lines.every(l=>l.p.length===4));
});

test('large grid sides tile within network limits and duplicate OSM ways are drawn once',async()=>{
  const large={...box,north:37.52,east:-118.34};
  let count=0;
  const lines=await terrainPaths({get:async(points,opts)=>{
    count++;assert.ok(distance(points)<=60000);assert.equal(opts.margin,0);return fixture;
  }},large);
  assert.ok(count>1);
  assert.deepEqual(lines,compactPaths(fixture.elements,large));
});

test('errors and slow networks omit the layer; late replies start no more work',async()=>{
  assert.equal(await terrainPaths({get:async()=>{throw Error('offline');}},box),undefined);
  const {promise,resolve}=Promise.withResolvers();let calls=0;
  assert.equal(await terrainPaths({get:()=>{calls++;return promise;}},{...box,north:37.52,east:-118.34},5),undefined);
  resolve(fixture);await new Promise(r=>setImmediate(r));assert.equal(calls,1);
});

test('heights return while paths are pending; a repeat gets the warmed final box without resampling',async()=>{
  const network=Promise.withResolvers(),finalBox={...box,east:box.east+.01};
  let lookups=0,samples=0;
  const get=watchGridCache({watchGrid:async(b,adaptive,onBounds)=>{
    samples++;onBounds(finalBox);return {...finalBox,heights:[123]};
  }},{get:async([sw,ne])=>{
    lookups++;assert.equal(sw.lng,finalBox.west);assert.equal(ne.lng,finalBox.east);return network.promise;
  }});
  const plain=await get(box,true,false);assert.equal(lookups,0);
  assert.deepEqual(await get(box,true,true),{...plain,pathsPending:true});
  assert.deepEqual(await get(box,true,false),plain);
  network.resolve(fixture);await new Promise(r=>setImmediate(r));
  assert.deepEqual(await get(box,true,true),{...plain,paths:compactPaths(fixture.elements,finalBox)});
  assert.equal(lookups,1);assert.equal(samples,1);
});

test('a failed elevation probe leaves the next request free to build both layers',async()=>{
  let fail=true;
  const get=watchGridCache({watchGrid:async(b,adaptive,ready)=>{
    if(fail)throw Error('missing DEM');ready(b);return b;
  }},{get:async()=>fixture});
  await assert.rejects(get(box,true,true),/missing DEM/);fail=false;
  assert.deepEqual(await get(box,true,true),{...box,paths:compactPaths(fixture.elements,box)});
});
