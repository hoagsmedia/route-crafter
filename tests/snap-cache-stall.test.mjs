import {test} from 'node:test';
import assert from 'node:assert/strict';

// A browser store that never answers (a known Safari IndexedDB stall) must never hold up a snap.
test('a stalled leg cache never holds up a snap, reading or saving',async()=>{
  globalThis.localStorage??={getItem:()=>null,setItem(){},removeItem(){}};
  const {Offline}=await import('../public/offline.js');
  const never=()=>new Promise(()=>{}),leg={mapOnly:true,points:[{lat:37,lng:-119},{lat:37,lng:-118.999}]};
  const store={getJSON:never,saveJSON:never};
  const got=await Promise.race([Offline.prototype.snap.call(store,{start:leg.points[0],end:leg.points[1],lenient:true},async()=>leg),new Promise(r=>setTimeout(r,2000,'hung'))]);
  assert.equal(got,leg);
});

// A write the browser abandons without a request error (storage full at commit) fires only `abort`.
test('saveJSON rejects when its transaction aborts',async()=>{
  globalThis.localStorage??={getItem:()=>null,setItem(){},removeItem(){}};
  const {Offline}=await import('../public/offline.js');
  const tx={error:Error('QuotaExceededError'),objectStore:()=>({put(){setTimeout(()=>tx.onabort?.());}})};
  const store={db:Promise.resolve({transaction:()=>tx})};
  const got=await Promise.race([Offline.prototype.saveJSON.call(store,'markups',[]).then(()=>'saved',e=>e.message),new Promise(r=>setTimeout(r,1000,'hung'))]);
  assert.equal(got,'QuotaExceededError');
});
