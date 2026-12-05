import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {People} from '../lib/people.mjs';

// Display units follow the person to every device: shown at once (online or not), sent when the server answers, and the
// latest choice wins.
test('the account keeps the latest units choice',()=>{
  const people=new People(new DatabaseSync(':memory:'));
  assert.equal(people.units('a@x'),null);
  assert.deepEqual(people.chooseUnits('A@x','metric',100,1000),{units:'metric',at:100});
  assert.deepEqual(people.chooseUnits('a@x','imperial',50,1000),{units:'metric',at:100},'an older choice sent late does not win');
  assert.deepEqual(people.chooseUnits('a@x','device',5000,1000),{units:'device',at:1000},'a clock ahead counts as now');
  assert.throws(()=>people.chooseUnits('a@x','furlongs',2000));assert.throws(()=>people.chooseUnits('a@x','metric',-1));
});

test('a choice made offline shows at once and is sent later; a newer one from another device is adopted',async t=>{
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
