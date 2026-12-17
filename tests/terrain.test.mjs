import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {Worker} from 'node:worker_threads';
import {PNG} from 'pngjs';
import * as geo from '../public/geo.js';
import {Terrain,climb,joinTiles} from '../lib/terrain.mjs';
import {rgbaBuffer} from '../lib/terrain-worker.mjs';

test('climb ignores sub-3 m terrain noise but keeps real ascents and descents',()=>{
  assert.deepEqual(climb([100,102,101,103,99]),{gain:3,loss:4});
  assert.deepEqual(climb([0,2.9,0,2.9]),{gain:0,loss:0});
  assert.deepEqual(climb([0,10,0,10]),{gain:20,loss:10});
  assert.deepEqual(climb([]),{gain:0,loss:0});
  // A flat trail with ±1.2 m DEM jitter is not 30 m of climbing.
  const jitter=Array.from({length:40},(_,i)=>350+(i%2?1.2:-1.2));
  assert.deepEqual(climb(jitter),{gain:0,loss:0});
  // A real 100 m climb and descent with jitter on top still counts (within the dead-band).
  const hill=[...Array.from({length:50},(_,i)=>300+i*2+(i%2?1:-1)),...Array.from({length:50},(_,i)=>400-i*2+(i%2?1:-1))];
  const {gain,loss}=climb(hill);
  assert.ok(gain>=94&&gain<=104,`gain ${gain}`);assert.ok(loss>=94&&loss<=104,`loss ${loss}`);
});
test('a cold elevation tile is fetched and decoded once for concurrent samples; failures are retried',async()=>{
  const terrain=new Terrain(new DatabaseSync(':memory:')),bytes=PNG.sync.write(new PNG({width:256,height:256}));
  let calls=0,fail=true;terrain.tileInfo=async()=>{calls++;if(fail)throw Error('offline');return {bytes,source:'model'};};
  await assert.rejects(terrain.pixel(12,10,10),/offline/);
  fail=false;calls=0;
  await Promise.all(Array.from({length:8},(_,i)=>terrain.pixel(12,10+i,10)));
  assert.equal(calls,1);
});
test('a profile across the date line samples the short way round',async()=>{
  const terrain=new Terrain(new DatabaseSync(':memory:')),seen=[];terrain.sample=async p=>{seen.push(p.lng);return {value:0,lidar:false};};
  await terrain.profile([{lat:52,lng:179.99},{lat:52,lng:-179.99}]);
  assert.ok(seen.length>2);assert.ok(seen.every(l=>Math.abs(l)>=179.98),`sampled ${seen.find(l=>Math.abs(l)<179.98)}`);
});
test('the next sample uses recovered lidar instead of retaining the temporary model',async()=>{
  const terrain=new Terrain(new DatabaseSync(':memory:'),{lidar:['http://localhost:1']}),bytes=PNG.sync.write(new PNG({width:256,height:256}));
  let source='model',calls=0;terrain.tileInfo=async()=>{calls++;return {bytes,source};};
  assert.equal((await terrain.pixel(15,10,10)).source,'model');await new Promise(r=>setImmediate(r));
  source='full';assert.equal((await terrain.pixel(15,10,10)).source,'full');
  assert.equal((await terrain.pixel(15,10,10)).source,'full');assert.equal(calls,2,'lidar is kept');
});
test('elevation tiles are stored as they arrive and refetched in the background after a month; a provider failure reads cleanly',async()=>{
  const db=new DatabaseSync(':memory:'),terrain=new Terrain(db),bytes=PNG.sync.write(Object.assign(new PNG({width:256,height:256}),{data:Buffer.alloc(256*256*4).fill(Buffer.from([128,0,0,255]))})),real=globalThis.fetch;
  let fetches=0;
  try{
    globalThis.fetch=async()=>{fetches++;return {ok:true,arrayBuffer:async()=>bytes};};
    assert.deepEqual(await terrain.tile(12,5,5),bytes);assert.deepEqual(await terrain.tile(12,5,5),bytes);assert.equal(fetches,1,'served from the store the second time');
    // Two months on: served at once from the store, and fetched again behind the scenes.
    db.prepare("UPDATE terrain_tiles SET fetched=fetched-60*86400000 WHERE key='12/5/5'").run();
    assert.deepEqual(await terrain.tile(12,5,5),bytes);await Promise.all(terrain.pending.values());assert.equal(fetches,2);
    assert.ok(Date.now()-db.prepare("SELECT fetched FROM terrain_tiles WHERE key='12/5/5'").get().fetched<5000,'the refreshed copy replaced it');
    // A network failure or timeout is reported in the planner's words, not the runtime's.
    globalThis.fetch=async()=>{throw new TypeError('fetch failed');};
    await assert.rejects(terrain.tile(12,6,6),{message:'Elevation tiles are temporarily unavailable.'});
  }finally{globalThis.fetch=real;}
});

test('only lidar fetches take slots and clients share a queued tile until the last one leaves',async()=>{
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
  const terrain=new Terrain(new DatabaseSync(':memory:'),{workers:1}),bytes=PNG.sync.write(new PNG({width:256,height:256}));
  terrain.model=async()=>bytes;t.mock.timers.enable({apis:['setTimeout']});
  const post=t.mock.method(Worker.prototype,'postMessage',()=>{}),jobs=Promise.allSettled([terrain.tile(8,0,0),terrain.tile(8,1,0)]);
  await Promise.resolve();const hung=terrain.workers[0].worker;assert.ok(hung);t.mock.timers.tick(30000);
  assert.deepEqual((await jobs).map(r=>r.reason.message),Array(2).fill('Terrain processing timed out. Try again.'));
  post.mock.restore();t.mock.timers.reset();
  assert.equal(PNG.sync.read(await terrain.tile(8,0,0)).width,256);assert.notEqual(terrain.workers[0].worker,hung);
});

test('warming a long route yields before work and caps each pod at 2000 tiles',async()=>{
  const terrain=new Terrain(new DatabaseSync(':memory:'),{lidar:['http://localhost:1234']}),batches=[];
  terrain.lidarGet=async(i,path,{payload})=>{assert.equal(path,'/prefetch');batches.push(JSON.parse(payload).tiles);};
  const run=terrain.prefetch(Array.from({length:50},(_,i)=>({lat:30+i/100,lng:-120+i/2})));
  assert.equal(batches.length,0);await run;assert.equal(batches.length,1);assert.equal(batches[0].length,2000);
});

const close=(a,b,tol,msg)=>assert.ok(Math.abs(a-b)<=tol,`${msg}: ${a} vs ${b}`);
const mock=f=>{const t=Object.create(Terrain.prototype);t.sample=async p=>({value:f(p),lidar:false});return t;};
const kx=111194.93*Math.cos(45*Math.PI/180);

test('a steady ascent reports the full route length, elevation range and gain',async()=>{
  const line=[];for(let x=0;x<=2000;x+=10)line.push({lat:45,lng:-120+x/kx});
  const p=await mock(p=>1000+((p.lng+120)*kx)/10).profile(line);
  close(p.samples.at(-1).distance,geo.distance(line),1e-6,'axis end');close(p.gain,200,0.5,'gain');assert.equal(p.loss,0);
  close(p.min,1000,1e-6,'low');close(p.max,1200,1e-6,'high');
});
test('a long profile captures a summit between chart samples',async()=>{
  const L=60000,peak=125.5*L/249,line=[];for(let x=0;x<=L;x+=10)line.push({lat:45,lng:-120+x/kx});
  const p=await mock(p=>2000-0.3*Math.abs((p.lng+120)*kx-peak)).profile(line);
  assert.ok(p.max>=1995,`max ${p.max}`);
});
test('climb on a 60 km route stays within five percent of dense sampling',async()=>{
  const f=p=>{const x=(p.lng+120)*kx;return 1000+20*Math.sin(2*Math.PI*x/1000)+8*Math.sin(2*Math.PI*x/370);};
  const L=60000,line=[];for(let x=0;x<=L;x+=10)line.push({lat:45,lng:-120+x/kx});
  const dense=[];for(let x=0;x<=L;x++)dense.push(f({lng:-120+x/kx}));
  const p=await mock(f).profile(line),ref=geo.climb(dense).gain;
  assert.ok(Math.abs(p.gain-ref)/ref<0.05,`gain ${p.gain} vs ${ref}`);
});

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

// A 256-px Terrarium tile whose every pixel encodes a height unique to its child and place.
function child(n){const png=new PNG({width:256,height:256});
  for(let y=0;y<256;y++)for(let x=0;x<256;x++){const v=Math.round((1000*n+x+y/256+32768)*256),i=(y*256+x)*4;png.data[i]=v>>16&255;png.data[i+1]=v>>8&255;png.data[i+2]=v&255;png.data[i+3]=255;}
  return png;}
const height=(d,w,x,y)=>{const i=(y*w+x)*4;return d[i]*256+d[i+1]+d[i+2]/256-32768;};

test('a 512-px tile is its four children side by side, every elevation bit-identical',()=>{
  const kids=[1,2,3,4].map(child),out=PNG.sync.read(joinTiles(kids));
  assert.equal(out.width,512);assert.equal(out.height,512);
  for(const [i,[ox,oy]] of [[0,0],[256,0],[0,256],[256,256]].entries())for(const [x,y] of [[0,0],[255,0],[17,201],[255,255]]){
    const at=((oy+y)*512+ox+x)*4,from=(y*256+x)*4;
    assert.deepEqual([...out.data.subarray(at,at+4)],[...kids[i].data.subarray(from,from+4)]);
    assert.equal(height(out.data,512,ox+x,oy+y),height(kids[i].data,256,x,y));}
  assert.throws(()=>joinTiles([child(1),child(2),child(3),new PNG({width:128,height:128})]));
});

test('a 512-pixel tile combines four children and caches only settled results',async()=>{
  const terrain=new Terrain(new DatabaseSync(':memory:'),{lidar:['http://localhost'],ram:1e6}),asked=[];let sources=['full','full','partial','full'];
  terrain.tileInfo=async(z,x,y)=>{asked.push([z,x,y].join('/'));return {bytes:Buffer.from([asked.length]),source:sources[(x&1)+(y&1)*2]};};
  terrain.renderTile=async({join})=>Buffer.concat(join);
  const tile=await terrain.tile512(14,10,20);
  assert.deepEqual(asked,['15/20/40','15/21/40','15/20/41','15/21/41']);assert.equal(tile.source,'partial');assert.deepEqual([...tile.bytes],[1,2,3,4]);
  assert.deepEqual(await terrain.tile512(14,10,20),tile);assert.equal(asked.length,4);// from memory
  sources=['full','pending','full','full'];
  assert.equal((await terrain.tile512(14,11,20)).source,'pending');await terrain.tile512(14,11,20);assert.equal(asked.length,12);// a stand-in is never kept
  await assert.rejects(terrain.tile512(17,0,0),/Invalid terrain tile/);await assert.rejects(terrain.tile512(3,8,0),/Invalid terrain tile/);
});

test('requests for the same cold 512-px tile at once share one join',async()=>{
  const terrain=new Terrain(new DatabaseSync(':memory:'),{lidar:['http://localhost'],ram:1e6}),kid={bytes:Buffer.from([7]),source:'full'};let joins=0;
  terrain.tileInfo=async()=>kid;terrain.renderTile=async({join})=>{joins++;await new Promise(setImmediate);return Buffer.concat(join);};
  const tiles=await Promise.all(Array.from({length:8},()=>terrain.tile512(14,10,20)));
  assert.equal(joins,1);assert.ok(tiles.every(t=>t===tiles[0]));
});

function service(options={}){
  const terrain=new Terrain(new DatabaseSync(':memory:'),{lidar:['http://localhost'],...options}),calls=[],gates=new Map();
  terrain.fromLidar=async(z,x,y)=>{calls.push(x);await gates.get(x)?.promise;return {bytes:Buffer.from([x,1,2,3]),source:'full'};};
  terrain.model=async()=>Buffer.from([9]);terrain.renderTile=async({bytes})=>bytes;
  return {terrain,calls,hold:x=>{const g=Promise.withResolvers();gates.set(x,g);return g;}};
}

test('finished tiles stay in memory until they expire or exceed the byte budget',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1e9});
  const {terrain,calls}=service({ram:10});
  const first=await terrain.tileInfo(13,1,0);assert.deepEqual(await terrain.tileInfo(13,1,0),first);assert.deepEqual(calls,[1]);
  // Ten bytes hold two 4-byte tiles: the least recently used leaves first.
  await terrain.tileInfo(13,2,0);await terrain.tileInfo(13,1,0);await terrain.tileInfo(13,3,0);assert.equal(terrain.ramBytes,8);
  await terrain.tileInfo(13,1,0);assert.deepEqual(calls,[1,2,3]);await terrain.tileInfo(13,2,0);assert.deepEqual(calls,[1,2,3,2]);
  // After an hour the pod is asked again (a new survey shows).
  t.mock.timers.tick(3600001);await terrain.tileInfo(13,2,0);assert.deepEqual(calls,[1,2,3,2,2]);
  // Off by default, and a tile the cluster could not give is never kept.
  const plain=service();await plain.terrain.tileInfo(13,1,0);await plain.terrain.tileInfo(13,1,0);assert.deepEqual(plain.calls,[1,1]);
  const down=service({ram:1e6});down.terrain.fromLidar=async()=>{down.calls.push(0);return null;};
  assert.equal((await down.terrain.tileInfo(13,1,0)).source,'model');await down.terrain.tileInfo(13,1,0);assert.equal(down.calls.length,2);
});

test('waiting lidar tiles are served newest first, and a full queue drops its oldest instead of refusing the newest',async()=>{
  const {terrain,calls,hold}=service({slots:1,queue:3}),gate=hold(0);
  const running=terrain.tileInfo(13,0,0),waiting=[1,2,3].map(x=>terrain.tileInfo(13,x,0));
  assert.equal(terrain.waiting.size,3);
  const newest=terrain.tileInfo(13,4,0);// the queue is full: tile 1 (asked for longest ago) gives way
  await assert.rejects(waiting[0],{status:503});assert.equal(terrain.waiting.size,3);
  gate.resolve();await Promise.all([running,waiting[1],waiting[2],newest]);
  assert.deepEqual(calls,[0,4,3,2]);assert.equal(terrain.slots,1);
});

test('slow lidar keeps loading after the map receives a temporary model tile',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  function impatientTile(x){
    const result=terrain.tileInfo(13,x,0,undefined,{patience:20});
    t.mock.timers.tick(20);
    return result;
  }
  const {terrain,calls,hold}=service({slots:1,ram:1e6}),gate=hold(5);
  const quick=await impatientTile(5);
  assert.deepEqual(quick,{bytes:Buffer.from([9]),source:'pending'});assert.deepEqual(calls,[5]);
  // Still being cut: the stand-in again (from memory), and no second pod request.
  assert.equal((await impatientTile(5)).source,'pending');assert.deepEqual(calls,[5]);
  // A tile waiting behind it keeps its place though its only asker was answered with the stand-in.
  assert.equal((await impatientTile(6)).source,'pending');assert.equal(terrain.waiting.size,1);
  gate.resolve();await new Promise(setImmediate);await new Promise(setImmediate);
  assert.equal((await terrain.tileInfo(13,5,0,undefined,{patience:20})).source,'full');
  assert.equal((await terrain.tileInfo(13,6,0,undefined,{patience:20})).source,'full');assert.deepEqual(calls,[5,6]);
  // A fast lidar answer is the answer; profiles and samples (no patience) always wait for the real tile.
  assert.equal((await terrain.tileInfo(13,7,0,undefined,{patience:500})).source,'full');
  const slow=hold(8),real=terrain.tileInfo(13,8,0);t.mock.timers.tick(30);slow.resolve();assert.equal((await real).source,'full');
  // A client gone before the stand-in is due still drops its queued tile.
  const busy=hold(9),first=terrain.tileInfo(13,9,0),leaving=new AbortController(),gone=terrain.tileInfo(13,10,0,leaving.signal,{patience:1000});
  await new Promise(setImmediate);assert.equal(terrain.waiting.size,1);leaving.abort();await assert.rejects(gone,{name:'AbortError'});assert.equal(terrain.waiting.size,0);
  busy.resolve();await first;
});

test('a timeout leaves jobs on the other terrain worker running',async t=>{
  const terrain=new Terrain(new DatabaseSync(':memory:'),{workers:2}),bytes=PNG.sync.write(child(1));
  t.mock.timers.enable({apis:['setTimeout']});
  const post=t.mock.method(Worker.prototype,'postMessage',()=>{});
  const hung=assert.rejects(terrain.renderTile({bytes,kind:'decode'}),/timed out/);
  post.mock.restore();t.mock.timers.tick(1000);
  const other=terrain.renderTile({bytes,kind:'decode'});
  assert.deepEqual(terrain.workers.map(w=>w.jobs.size),[1,1]);
  t.mock.timers.tick(29000);await hung;
  assert.deepEqual(await other,child(1).data);assert.equal(terrain.workers[0],null);
  assert.deepEqual(await terrain.renderTile({bytes,kind:'decode'}),child(1).data);
  assert.ok(terrain.workers[0]);
});

test('RGBA transfer detaches only a full buffer and copies exactly the pixels of a subview',()=>{
  const pixels=Buffer.alloc(4,7);
  assert.equal(rgbaBuffer(pixels),pixels.buffer);
  for(const offset of [0,4]){
    const backing=Buffer.alloc(8,99),view=backing.subarray(offset,offset+4);
    pixels.copy(view);
    const bytes=rgbaBuffer(view),received=structuredClone(bytes,{transfer:[bytes]});
    assert.deepEqual(Buffer.from(received),pixels);
    assert.equal(backing.byteLength,8);assert.equal(backing[offset?0:4],99);
  }
});

test('model validation decodes before storage, including tiles with plausible dimensions',async t=>{
  const terrain=new Terrain(new DatabaseSync(':memory:'));
  let bytes=PNG.sync.write(child(1)).subarray(0,40);
  t.mock.method(globalThis,'fetch',async()=>({ok:true,arrayBuffer:async()=>bytes}));
  await assert.rejects(terrain.model(12,1,1));assert.equal(terrain.store.bytes,0);
  bytes=PNG.sync.write(new PNG({width:256,height:128}));
  await assert.rejects(terrain.model(12,1,1),/dimensions/);assert.equal(terrain.store.bytes,0);
  bytes=PNG.sync.write(child(2));assert.deepEqual(await terrain.model(12,1,1),bytes);
});

test('terrain environment accepts zero decoded MiB, clamps workers and defaults nonfinite values',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  for(const key of ['TERRAIN_DECODED_MB','TERRAIN_WORKERS']){
    const saved=process.env[key];
    t.after(()=>{if(saved===undefined)delete process.env[key];else process.env[key]=saved;});
    delete process.env[key];
  }
  const limits=()=>{const terrain=new Terrain(db);return [terrain.decodedLimit,terrain.workers.length];};
  assert.deepEqual(limits(),[128*2**20,2]);
  process.env.TERRAIN_DECODED_MB='Infinity';process.env.TERRAIN_WORKERS='bad';
  assert.deepEqual(limits(),[128*2**20,2]);
  process.env.TERRAIN_DECODED_MB='0.5';process.env.TERRAIN_WORKERS='8';
  assert.deepEqual(limits(),[2**19,4]);
  process.env.TERRAIN_DECODED_MB='0';process.env.TERRAIN_WORKERS='0';
  const terrain=new Terrain(db),bytes=PNG.sync.write(child(1));
  assert.equal(terrain.workers.length,1);assert.equal(terrain.decodedLimit,0);
  let calls=0;terrain.tileInfo=async()=>{calls++;return {bytes,source:'model'};};
  await terrain.pixel(12,0,0);await terrain.pixel(12,0,0);
  assert.equal(calls,2);assert.equal(terrain.images.size,0);assert.equal(terrain.decodedBytes,0);
});

test('decoded sampling and profiles retain subpixel heights and evict by RGBA bytes in LRU order',async()=>{
  const size=256*256*4,terrain=new Terrain(new DatabaseSync(':memory:'),{decoded:2*size}),bytes=PNG.sync.write(child(1));
  let calls=0;terrain.tileInfo=async()=>{calls++;return {bytes,source:'model'};};
  for(const x of [0,1,0,2,0,1]){await terrain.pixel(12,x*256,0);assert.ok(terrain.decodedBytes<=2*size);}
  assert.equal(calls,4);assert.equal(terrain.decodedBytes,2*size);
  const at=x=>({lat:0,lng:(x+.5)*360/2**20});
  // At the equator the two rows are 255 and 0 of adjacent tiles.
  const expected=x=>1000+x+127.5/256;
  assert.deepEqual(await terrain.sample(at(10.25)),{value:expected(10.25),lidar:false});
  const {samples}=await terrain.profile([at(10.25),at(12.25)]);
  assert.ok(samples.length>2);
  for(const p of samples)assert.ok(Math.abs(p.altitude-expected(p.lng*2**20/360-.5))<1e-7);
  assert.equal(terrain.decodedBytes,2*size);
});

test('terrain never synchronously reads a PNG on the request thread',async()=>{
  const {readFile}=await import('node:fs/promises');
  assert.doesNotMatch(await readFile(new URL('../lib/terrain.mjs',import.meta.url),'utf8'),/PNG\.sync\.read/);
});
