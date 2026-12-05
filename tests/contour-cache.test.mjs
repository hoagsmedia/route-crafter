import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cachedContours} from '../public/contour-cache.js';

test('contour reload reuses transferable tiles, separates units, expires stand-ins and survives storage failures',async t=>{
  const rows=new Map();
  const request=result=>{const req={result};queueMicrotask(()=>req.onsuccess());return req;};
  let denied=false,calls=0;
  const store={get:key=>request(structuredClone(rows.get(key))),put:(row,key)=>rows.set(key,structuredClone(row)),count:()=>request(rows.size)};
  const db={transaction(){if(denied)throw Error('Storage denied');return {objectStore:()=>store};}};
  globalThis.indexedDB={open:()=>request(db)};t.after(()=>delete globalThis.indexedDB);
  const generate=async()=>({data:Uint8Array.of(++calls).buffer}),abort=new AbortController();
  const read=async(units='metric')=>{
    const {data}=await cachedContours(generate)({url:'dem-contour://14/1/2?units='+units},abort);
    return new Uint8Array(structuredClone(data,{transfer:[data]}))[0];
  };
  assert.equal(await read(),1);assert.equal(await read(),1);assert.equal(await read('feet'),2);
  for(const row of rows.values())row.written=0;
  assert.equal(await read(),3);denied=true;assert.equal(await read(),4);
  abort.abort();await assert.rejects(read(),{name:'AbortError'});assert.equal(calls,4);
});
