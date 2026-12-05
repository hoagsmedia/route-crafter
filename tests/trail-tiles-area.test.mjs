import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Networks} from '../lib/network.mjs';

// Long routes (points up to 60 km apart) ask the trail service for areas larger than it answers at once: in tiles,
// each map element kept once; any tile failing fails the whole (so it falls back as one failed request did).
test('a large area is asked for in tiles and joined once each',async t=>{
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
