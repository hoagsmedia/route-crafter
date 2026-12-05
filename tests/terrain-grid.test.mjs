import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Terrain} from '../lib/terrain.mjs';

// The Watch's wireframe grid: north row first, west to east, bilinear between model pixels at zoom 12.
test('a height grid is laid out north row first, west to east',async()=>{
  const t=Object.create(Terrain.prototype);t.pixel=async(z,X,Y)=>{assert.equal(z,12);return {value:X-Y,source:'model'};};
  const h=await t.grid({west:-117.3,south:32.7,east:-117.2,north:32.8},5,4);
  assert.equal(h.length,20);assert.ok(h.every(Number.isInteger));
  assert.ok(h[4]>h[0],'rises eastward');assert.ok(h[15]<h[0],'falls southward (pixel Y grows southward)');
});

test('grid bounds are checked before allocating or sampling',async()=>{
  const t=Object.create(Terrain.prototype),box={west:0,south:0,east:0.1,north:0.1};
  t.pixel=async()=>({value:123});
  for(const [cols,rows] of [[1,64],[96,97],[1e10,96],[8.5,8],[NaN,96]])
    await assert.rejects(t.grid(box,cols,rows),/dimensions/);
  await assert.rejects(t.grid({...box,north:Infinity},96,96),/area/i);
  const full=await t.grid(box,96,96);
  assert.equal(full.length,9216);assert.ok(full.every(h=>h===123));
});

test('only relief over 800 m widens an opted-in box, keeping its aspect ratio',async()=>{
  const t=Object.create(Terrain.prototype),box={west:1,south:40,east:1.1,north:40.04};
  let relief=800,calls=[];
  t.grid=async(box,cols,rows)=>{calls.push([cols,rows]);return Array.from({length:cols*rows},(_,i)=>i===1?relief-200:-200);};
  const local=await t.watchGrid(box,true);
  assert.equal(local.west,box.west);assert.deepEqual(calls,[[16,16],[64,33]]);
  relief++;calls=[];
  const mountain=await t.watchGrid(box,true);
  assert.deepEqual(calls,[[16,16],[96,67]]);
  const kx=111320*Math.cos(40.02*Math.PI/180);
  for(const metres of [(box.west-mountain.west)*kx,(mountain.east-box.east)*kx,(box.south-mountain.south)*110540,(mountain.north-box.north)*110540])
    assert.ok(Math.abs(metres-2500)<1e-7);
  calls=[];const legacy=await t.watchGrid(box,false);
  assert.equal(legacy.north,box.north);assert.deepEqual(calls,[[64,33]]);
});

test('if mountain padding cannot fit, the local grid still works without a probe',async()=>{
  const t=Object.create(Terrain.prototype);
  t.grid=async(box,cols,rows)=>{assert.equal(Math.max(cols,rows),64);return new Array(cols*rows).fill(0);};
  for(const box of [{west:0,south:0,east:0.5,north:0.1},{west:179.9,south:0,east:179.99,north:0.1},{west:0,south:84.9,east:0.1,north:84.99}]){
    const g=await t.watchGrid(box,true);
    assert.equal(g.west,box.west);assert.equal(g.north,box.north);
  }
});
