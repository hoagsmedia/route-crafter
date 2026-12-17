import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Offline} from '../public/offline.js';

test('snap storage preserves complete directional legs, isolates modes, expires and bounds writes',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const store=new Map(),offline=Object.assign(Object.create(Offline.prototype),{getJSON:async k=>store.get(k),saveJSON:async(k,v)=>store.set(k,v)});
  const start={lat:1,lng:2},end={lat:1.01,lng:2},leg={points:[start,{lat:1.005,lng:2.01},end],rough:[[0,1]],snapped:[start,end],mapOnly:true};
  let calls=0;const load=async()=>{calls++;return leg;};
  for(const pair of [{start,end},{start,end},{start:end,end:start},{start,end,lenient:true}])assert.deepEqual(await offline.snap(pair,load),leg);
  assert.equal(calls,3);
  for(const hit of store.values())hit.expires=0;
  await offline.snap({start,end},load);assert.equal(calls,4);
  for(let i=0;i<200;i++)await offline.snap({start:{...start,lng:i/100},end},load);
  assert.ok(store.size<=128);store.clear();
  for(const changes of [{usedTracks:true},{mapOnly:false},{stale:true},{extra:'a'.repeat(32768)}])await offline.snap({start,end},async()=>({...leg,...changes}));
  assert.equal(store.size,0);
  Object.assign(offline,{getJSON:async()=>{throw Error('storage denied');},saveJSON:async()=>{throw Error('quota exceeded');}});
  assert.deepEqual(await offline.snap({start,end},load),leg);
  await assert.rejects(offline.snap({start,end},async()=>{throw Error('disconnected');}),/disconnected/);
});

test('a stalled cache read or write cannot block a snap',{timeout:2000},async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const never=()=>new Promise(()=>{});
  const leg={mapOnly:true,points:[{lat:37,lng:-119},{lat:37,lng:-118.999}]};
  const store={getJSON:never,saveJSON:t.mock.fn(never)};
  const snap=Offline.prototype.snap.call(store,{start:leg.points[0],end:leg.points[1],lenient:true},async()=>leg);
  t.mock.timers.tick(200);
  assert.equal(await snap,leg);
  assert.equal(store.saveJSON.mock.callCount(),1);
});

test('a transaction abort reports the storage error even without a request error',{timeout:1000},async()=>{
  const tx={error:Error('QuotaExceededError'),objectStore:()=>({put(){queueMicrotask(()=>tx.onabort?.());}})};
  const store={db:Promise.resolve({transaction:()=>tx})};
  await assert.rejects(Offline.prototype.saveJSON.call(store,'markups',[]),{message:'QuotaExceededError'});
});
