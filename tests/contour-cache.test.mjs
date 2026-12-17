import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cachedContours,noteStandIn,demTiles} from '../public/contour-cache.js';

function contourStore(t){
  const rows=new Map();
  const request=result=>{const req={result};queueMicrotask(()=>req.onsuccess());return req;};
  let denied=false;
  const store={get:key=>request(structuredClone(rows.get(key))),put:(row,key)=>rows.set(key,structuredClone(row)),count:()=>request(rows.size)};
  const db={close(){},transaction(){if(denied)throw Error('Storage denied');return {objectStore:()=>store};}};
  globalThis.indexedDB={open:()=>request(db)};
  t.after(()=>{db.onversionchange?.();delete globalThis.indexedDB;});
  return {rows,deny(){denied=true;}};
}

test('contour reload reuses transferable tiles, separates units, expires stand-ins and survives storage failures',async t=>{
  const {rows,deny}=contourStore(t);
  let calls=0;
  const generate=async()=>({data:Uint8Array.of(++calls).buffer}),abort=new AbortController();
  const read=async(units='metric')=>{
    const {data}=await cachedContours(generate)({url:'dem-contour://14/1/2?units='+units},abort);
    return new Uint8Array(structuredClone(data,{transfer:[data]}))[0];
  };
  assert.equal(await read(),1);assert.equal(await read(),1);assert.equal(await read('feet'),2);
  for(const row of rows.values())row.written=0;
  assert.equal(await read(),3);deny();assert.equal(await read(),4);
  abort.abort();await assert.rejects(read(),{name:'AbortError'});assert.equal(calls,4);
});

test('contour tiles near a stand-in terrain tile are neither kept nor reused while it can be in play',async t=>{
  contourStore(t);
  let calls=0;const generate=async()=>({data:Uint8Array.of(++calls).buffer}),abort=new AbortController();
  const read=async url=>{const {data}=await cachedContours(generate)({url},abort);return new Uint8Array(data)[0];};
  // A real tile is kept and reused.
  assert.equal(await read('dem-contour://14/100/200?u=m'),1);assert.equal(await read('dem-contour://14/100/200?u=m'),1);
  // Its neighbour's terrain arrives as a stand-in: the kept copy is not reused, and the fresh one is not kept.
  noteStandIn('14/101/201');
  assert.equal(await read('dem-contour://14/100/200?u=m'),2);assert.equal(await read('dem-contour://14/100/200?u=m'),3);
  // A tile two away does not read that terrain tile; past its ten-minute life the stand-in no longer counts.
  assert.equal(await read('dem-contour://14/103/200?u=m'),4);assert.equal(await read('dem-contour://14/103/200?u=m'),4);
  // (The copy traced before the stand-in arrived is good again.)
  noteStandIn('14/101/201',Date.now()-600001);
  assert.equal(await read('dem-contour://14/100/200?u=m'),1);
  noteStandIn('<img>');assert.equal(await read('dem-contour://14/100/200?u=m'),1);assert.equal(calls,4);
});

test('contour tiles wrap east to west and clip neighbours at the poles and maximum zoom',()=>{
  assert.deepEqual(demTiles(3,0,0),['3/7/0','3/0/0','3/1/0','3/7/1','3/0/1','3/1/1']);
  // Above maxzoom the zoom-15 parents of the nine zoom-16 neighbours are read.
  assert.deepEqual(demTiles(16,2,2),['15/0/0','15/1/0','15/0/1','15/1/1']);
});
