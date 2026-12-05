import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {Terrain} from '../lib/terrain.mjs';

function service(options={}){
  const terrain=new Terrain(new DatabaseSync(':memory:'),{lidar:['http://localhost'],...options}),calls=[],gates=new Map();
  terrain.fromLidar=async(z,x,y)=>{calls.push(x);await gates.get(x)?.promise;return {bytes:Buffer.from([x,1,2,3]),source:'full'};};
  terrain.model=async()=>Buffer.from([9]);terrain.renderTile=async({bytes})=>bytes;
  return {terrain,calls,hold:x=>{const g=Promise.withResolvers();gates.set(x,g);return g;}};
}

test('finished tiles are kept in memory: a repeat view asks neither the pod nor the worker, within the byte budget and its lifetime',async t=>{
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

test('the map route gets the global model at once when lidar is slow, and the lidar goes on being cut for the next ask',async()=>{
  const {terrain,calls,hold}=service({slots:1,ram:1e6}),gate=hold(5);
  const quick=await terrain.tileInfo(13,5,0,undefined,{patience:20});
  assert.deepEqual(quick,{bytes:Buffer.from([9]),source:'pending'});assert.deepEqual(calls,[5]);
  // Still being cut: the stand-in again (from memory), and no second pod request.
  assert.equal((await terrain.tileInfo(13,5,0,undefined,{patience:20})).source,'pending');assert.deepEqual(calls,[5]);
  // A tile waiting behind it keeps its place though its only asker was answered with the stand-in.
  assert.equal((await terrain.tileInfo(13,6,0,undefined,{patience:20})).source,'pending');assert.equal(terrain.waiting.size,1);
  gate.resolve();await new Promise(setImmediate);await new Promise(setImmediate);
  assert.equal((await terrain.tileInfo(13,5,0,undefined,{patience:20})).source,'full');
  assert.equal((await terrain.tileInfo(13,6,0,undefined,{patience:20})).source,'full');assert.deepEqual(calls,[5,6]);
  // A fast lidar answer is the answer; profiles and samples (no patience) always wait for the real tile.
  assert.equal((await terrain.tileInfo(13,7,0,undefined,{patience:500})).source,'full');
  const slow=hold(8),real=terrain.tileInfo(13,8,0);setTimeout(()=>slow.resolve(),30);assert.equal((await real).source,'full');
  // A client gone before the stand-in is due still drops its queued tile.
  const busy=hold(9),first=terrain.tileInfo(13,9,0),leaving=new AbortController(),gone=terrain.tileInfo(13,10,0,leaving.signal,{patience:1000});
  await new Promise(setImmediate);assert.equal(terrain.waiting.size,1);leaving.abort();await assert.rejects(gone,{name:'AbortError'});assert.equal(terrain.waiting.size,0);
  busy.resolve();await first;
});
