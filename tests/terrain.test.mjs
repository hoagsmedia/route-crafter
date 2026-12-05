import {test} from 'node:test';
import assert from 'node:assert/strict';
import {climb} from '../lib/terrain.mjs';

test('climb ignores sub-3 m terrain noise but keeps real ascents and descents',()=>{
  // A flat trail with ±1.2 m DEM jitter is not 30 m of climbing.
  const jitter=Array.from({length:40},(_,i)=>350+(i%2?1.2:-1.2));
  assert.deepEqual(climb(jitter),{gain:0,loss:0});
  // A real 100 m climb and descent with jitter on top still counts (within the dead-band).
  const hill=[...Array.from({length:50},(_,i)=>300+i*2+(i%2?1:-1)),...Array.from({length:50},(_,i)=>400-i*2+(i%2?1:-1))];
  const {gain,loss}=climb(hill);
  assert.ok(gain>=94&&gain<=104,`gain ${gain}`);assert.ok(loss>=94&&loss<=104,`loss ${loss}`);
});
test('a cold elevation tile is fetched and decoded once for concurrent samples; failures are retried',async()=>{
  const {Terrain}=await import('../lib/terrain.mjs'),{PNG}=await import('pngjs'),{DatabaseSync}=await import('node:sqlite');
  const terrain=new Terrain(new DatabaseSync(':memory:')),bytes=PNG.sync.write(new PNG({width:256,height:256}));
  let calls=0,fail=true;terrain.tileInfo=async()=>{calls++;if(fail)throw Error('offline');return {bytes,source:'model'};};
  await assert.rejects(terrain.pixel(12,10,10),/offline/);
  fail=false;calls=0;
  await Promise.all(Array.from({length:8},(_,i)=>terrain.pixel(12,10+i,10)));
  assert.equal(calls,1);
});
test('a profile across the date line samples the short way round',async()=>{
  const {Terrain}=await import('../lib/terrain.mjs'),{DatabaseSync}=await import('node:sqlite');
  const terrain=new Terrain(new DatabaseSync(':memory:')),seen=[];terrain.sample=async p=>{seen.push(p.lng);return {value:0,lidar:false};};
  await terrain.profile([{lat:52,lng:179.99},{lat:52,lng:-179.99}]);
  assert.ok(seen.length>2);assert.ok(seen.every(l=>Math.abs(l)>=179.98),`sampled ${seen.find(l=>Math.abs(l)<179.98)}`);
});
test('a lidar stand-in sample is not kept: once the lidar recovers, the next sample reads it',async()=>{
  const {Terrain}=await import('../lib/terrain.mjs'),{PNG}=await import('pngjs'),{DatabaseSync}=await import('node:sqlite');
  const terrain=new Terrain(new DatabaseSync(':memory:'),{lidar:['http://localhost:1']}),bytes=PNG.sync.write(new PNG({width:256,height:256}));
  let source='model',calls=0;terrain.tileInfo=async()=>{calls++;return {bytes,source};};
  assert.equal((await terrain.pixel(15,10,10)).source,'model');await new Promise(r=>setImmediate(r));
  source='full';assert.equal((await terrain.pixel(15,10,10)).source,'full');
  assert.equal((await terrain.pixel(15,10,10)).source,'full');assert.equal(calls,2,'lidar is kept');
});
test('elevation tiles are stored as they arrive and refetched in the background after a month; a provider failure reads cleanly',async()=>{
  const {Terrain}=await import('../lib/terrain.mjs'),{PNG}=await import('pngjs'),{DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(':memory:'),terrain=new Terrain(db),bytes=PNG.sync.write(Object.assign(new PNG({width:256,height:256}),{data:Buffer.alloc(256*256*4).fill(Buffer.from([128,0,0,255]))})),real=globalThis.fetch;
  let fetches=0;
  try{
    globalThis.fetch=async()=>{fetches++;return {ok:true,arrayBuffer:async()=>bytes};};
    assert.deepEqual(await terrain.tile(12,5,5),bytes);assert.deepEqual(await terrain.tile(12,5,5),bytes);assert.equal(fetches,1,'served from the store the second time');
    // Two months on: served at once from the store, and fetched again behind the scenes.
    db.prepare("UPDATE terrain_tiles SET fetched=fetched-60*86400000 WHERE key='12/5/5'").run();
    assert.deepEqual(await terrain.tile(12,5,5),bytes);await new Promise(r=>setTimeout(r,20));assert.equal(fetches,2);
    assert.ok(Date.now()-db.prepare("SELECT fetched FROM terrain_tiles WHERE key='12/5/5'").get().fetched<5000,'the refreshed copy replaced it');
    // A network failure or timeout is reported in the planner's words, not the runtime's.
    globalThis.fetch=async()=>{throw new TypeError('fetch failed');};
    await assert.rejects(terrain.tile(12,6,6),{message:'Elevation tiles are temporarily unavailable.'});
  }finally{globalThis.fetch=real;}
});

test('only lidar fetches take slots and clients share a queued tile until the last one leaves',async()=>{
  const {Terrain}=await import('../lib/terrain.mjs'),{DatabaseSync}=await import('node:sqlite');
  const terrain=new Terrain(new DatabaseSync(':memory:'),{lidar:['http://localhost']}),calls=[];
  const gate=Promise.withResolvers(),fallback=Promise.withResolvers();
  terrain.fromLidar=async(z,x)=>{calls.push(x);await gate.promise;return x===0?null:{bytes:Buffer.from([x]),source:'full'};};
  terrain.model=async(z)=>z===9?Buffer.from([9]):fallback.promise;/* zoom 9: below the lidar */terrain.renderTile=async({bytes})=>bytes;
  const active=Array.from({length:6},(_,x)=>terrain.tileInfo(13,x,0));
  const a=new AbortController(),b=new AbortController(),c=new AbortController();
  const gone=Promise.allSettled([terrain.tileInfo(13,6,0,a.signal),terrain.tileInfo(13,6,0,b.signal)]);
  a.abort();assert.equal(terrain.waiting.size,1);b.abort();assert.equal(terrain.waiting.size,0);assert.equal(terrain.tiles.size,6);
  const peer=terrain.tileInfo(13,7,0,c.signal),sample=terrain.tileInfo(13,7,0);c.abort();
  assert.deepEqual(await terrain.tile(9,0,0),Buffer.from([9]));assert.equal(calls.length,6);
  assert.deepEqual((await gone).map(r=>r.reason.name),['AbortError','AbortError']);
  gate.resolve();assert.deepEqual(await peer,await sample);assert.deepEqual(calls,[0,1,2,3,4,5,7]);assert.equal(terrain.slots,6);
  fallback.resolve(Buffer.from([0]));await Promise.all(active);
  await terrain.tile(13,6,0);assert.equal(calls.at(-1),6);
});

test('a hung terrain worker releases its jobs and the next tile uses a fresh worker',async t=>{
  const {Terrain}=await import('../lib/terrain.mjs'),{Worker}=await import('node:worker_threads'),{PNG}=await import('pngjs'),{DatabaseSync}=await import('node:sqlite');
  const terrain=new Terrain(new DatabaseSync(':memory:')),bytes=PNG.sync.write(new PNG({width:256,height:256}));
  terrain.model=async()=>bytes;t.mock.timers.enable({apis:['setTimeout']});
  const post=t.mock.method(Worker.prototype,'postMessage',()=>{}),jobs=Promise.allSettled([terrain.tile(8,0,0),terrain.tile(8,1,0)]);
  await Promise.resolve();const hung=terrain.worker;assert.ok(hung);t.mock.timers.tick(30000);
  assert.deepEqual((await jobs).map(r=>r.reason.message),Array(2).fill('Terrain processing timed out. Try again.'));
  post.mock.restore();t.mock.timers.reset();
  assert.equal(PNG.sync.read(await terrain.tile(8,0,0)).width,256);assert.notEqual(terrain.worker,hung);
});

test('warming a long route yields before work and caps each pod at 2000 tiles',async()=>{
  const {Terrain}=await import('../lib/terrain.mjs'),{DatabaseSync}=await import('node:sqlite');
  const terrain=new Terrain(new DatabaseSync(':memory:'),{lidar:['http://localhost:1234']}),batches=[];
  terrain.lidarGet=async(i,path,{payload})=>{assert.equal(path,'/prefetch');batches.push(JSON.parse(payload).tiles);};
  const run=terrain.prefetch(Array.from({length:50},(_,i)=>({lat:30+i/100,lng:-120+i/2})));
  assert.equal(batches.length,0);await run;assert.equal(batches.length,1);assert.equal(batches[0].length,2000);
});
