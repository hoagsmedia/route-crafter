import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {Water,isOpenWater} from '../lib/water.mjs';

// Two real basemap tiles at z12 (Protomaps, from cluster/basemap): Lake Tahoe's middle, and San Francisco's Ocean Beach
// (land in the east, the Pacific in the west). Any other tile is outside the extract (204): unknown, never water.
const tiles={'682/1563':'water-12-682-1563.mvt','654/1583':'water-12-654-1583.mvt'};
const fetchTile=async(z,x,y)=>{assert.equal(z,12);const f=tiles[x+'/'+y];
  return f?{status:200,body:readFileSync(join(import.meta.dirname,'fixtures',f))}:{status:204,body:Buffer.alloc(0)};};
const lake={lat:39.13,lng:-120.01},ocean={lat:37.73,lng:-122.515},city={lat:37.75,lng:-122.45},park={lat:37.77,lng:-122.47};

test('points in a lake or the sea are open water; land and unknown places are not',async()=>{
  const w=new Water(fetchTile);
  assert.equal(await w.wet(lake),true);assert.equal(await w.wet(ocean),true);
  assert.equal(await w.wet(city),false);assert.equal(await w.wet(park),false);
  assert.equal(await w.wet({lat:30,lng:-140}),false,'outside the extract: unknown');
});

test('a line into the sea reports its stretch over water and a wet end; a line on land none',async()=>{
  const w=new Water(fetchTile);
  const dry=await w.check([city,park]);assert.deepEqual(dry,{run:0,start:false,end:false});
  const wet=await w.check([city,ocean]);assert.equal(wet.end,true);assert.equal(wet.start,false);assert.ok(wet.run>0,JSON.stringify(wet));
  // On the shoreline (within 40 m of land) is not "in the sea": z12 shores are simplified.
  assert.equal((await w.check([city,{lat:37.76,lng:-122.5113}])).end,false);
  // A basemap failure is not remembered as dry land: the next check asks again.
  let calls=0;const flaky=new Water(async(z,x,y)=>{calls++;if(calls===1)return {status:503,body:Buffer.alloc(0)};return fetchTile(z,x,y);});
  await assert.rejects(flaky.wet(lake));assert.equal(await flaky.wet(lake),true);
});

test('rivers and canals are not open water (a straight leg over a stream is a ford)',()=>{
  assert.equal(isOpenWater({kind:'water',kind_detail:'river'}),false);assert.equal(isOpenWater({kind:'water',kind_detail:'canal'}),false);
  assert.equal(isOpenWater({kind:'water',kind_detail:'lake'}),true);assert.equal(isOpenWater({kind:'ocean'}),true);assert.equal(isOpenWater({kind:'water'}),true);
});
