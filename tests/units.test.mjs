import test from 'node:test';
import assert from 'node:assert/strict';

test('offline unit choices sync when online and yield to newer choices on other devices',async t=>{
  const store=new Map(),win=new EventTarget();
  Object.assign(globalThis,{window:win,localStorage:{getItem:k=>store.has(k)?store.get(k):null,setItem:(k,v)=>store.set(k,String(v)),removeItem:k=>store.delete(k)}});
  t.after(()=>{delete globalThis.window;delete globalThis.localStorage;});
  const {setUnits,units,syncAccountUnits}=await import('../public/units.js');
  setUnits('imperial');let changes=0;win.addEventListener('unitschange',()=>changes++);
  let server={units:'imperial',at:0},calls=[];
  const api=async(path,method,body)=>{calls.push([path,method]);if(path==='session')return {user:{units:server}};
    if(body.at>server.at)server={units:body.units,at:body.at};return {units:server};};
  // Offline: the switch is immediate; nothing reaches the server.
  setUnits('metric');assert.equal(units(),'metric');assert.equal(changes,1);
  // Back online: sent, and the server has it.
  await syncAccountUnits(api);assert.equal(server.units,'metric');assert.equal(store.get('route-crafter-units-pending'),undefined);
  // Another device chooses imperial later: picked up when this one checks.
  server={units:'imperial',at:Date.now()+5};calls=[];
  await syncAccountUnits(api);assert.equal(units(),'imperial');assert.equal(changes,2);assert.deepEqual(calls,[['session',undefined]]);
  // Checking again changes nothing and sends nothing.
  calls=[];await syncAccountUnits(api,server);assert.deepEqual(calls,[]);assert.equal(changes,2);
  // A choice sent while a newer one is stored gives way to it.
  setUnits('metric');store.set('route-crafter-units-at','1');server={units:'imperial',at:Date.now()};
  await syncAccountUnits(api);assert.equal(units(),'imperial');
});

test('distance and elevation round in the selected units, including at the ten-unit boundary',async t=>{
  globalThis.window=new EventTarget();
  t.after(()=>delete globalThis.window);
  const units=await import('../public/units.js');
  units.setUnits('imperial');
  assert.equal(units.formatDistance(1609.344),'1.00 mi');assert.equal(units.formatDistance(16093.44),'10.0 mi');
  assert.equal(units.formatElevation(1000),'3,281 ft');assert.equal(units.formatElevation(8848.86),'29,032 ft');
  assert.equal(units.formatDistance(9.996*1609.344),'10.0 mi');
  units.setUnits('metric');
  assert.equal(units.formatDistance(1000),'1.00 km');assert.equal(units.formatElevation(1000.4),'1,000 m');
  assert.equal(units.formatDistance(9995),'10.0 km');
});

test('moving time rounds a full minute into the next hour',async()=>{
  const units=await import('../public/units.js');
  assert.equal(units.formatMinutes(59.6),'1 h 00 min');assert.equal(units.formatMinutes(119.5),'2 h 00 min');
  assert.deepEqual([3590,7170,7199].map(s=>units.formatMinutes(s/60)),['1 h 00 min','2 h 00 min','2 h 00 min']);
});
