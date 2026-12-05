import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {cachedContours,noteStandIn,demTiles} from '../public/contour-cache.js';
import {freezingShift} from '../public/temperature-scale.js';
import {withTimeout} from '../public/reachability.js';

test('contour tiles near a stand-in terrain tile are neither kept nor reused while it can be in play',async t=>{
  const rows=new Map();
  const request=result=>{const req={result};queueMicrotask(()=>req.onsuccess());return req;};
  const store={get:key=>request(structuredClone(rows.get(key))),put:(row,key)=>rows.set(key,structuredClone(row)),count:()=>request(rows.size)};
  globalThis.indexedDB={open:()=>request({transaction:()=>({objectStore:()=>store})})};t.after(()=>delete globalThis.indexedDB);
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

test('demTiles: the 3×3 terrain block a contour tile reads, wrapped east-west and clipped at the poles and maxzoom',()=>{
  assert.deepEqual(demTiles(3,0,0),['3/7/0','3/0/0','3/1/0','3/7/1','3/0/1','3/1/1']);
  // Above maxzoom the zoom-15 parents of the nine zoom-16 neighbours are read.
  assert.deepEqual(demTiles(16,2,2),['15/0/0','15/1/0','15/0/1','15/1/1']);
});

test('the freezing line moves only by 30 m or more, and appears or goes at once',()=>{
  assert.equal(freezingShift(null,1500),1500);assert.equal(freezingShift(1500,null),null);
  assert.equal(freezingShift(1500,1520),1500);assert.equal(freezingShift(1500,1480),1500);
  assert.equal(freezingShift(1500,1530),1530);assert.equal(freezingShift(1500,1470),1470);
  assert.equal(freezingShift(1500,undefined),undefined);
});

test('withTimeout: a timer joins the caller signal, either one aborts',async()=>{
  assert.equal(withTimeout(undefined,10).aborted,false);
  const user=new AbortController(),both=withTimeout(user.signal,60000);user.abort();assert.equal(both.aborted,true);
  const late=withTimeout(new AbortController().signal,5);await new Promise(r=>setTimeout(r,30));
  assert.equal(late.aborted,true);assert.equal(late.reason.name,'TimeoutError');
});

test('a failed crossings lookup is asked again; a refused one is remembered',async t=>{
  globalThis.window??={addEventListener(){},dispatchEvent(){}};
  const answers=[()=>{throw new TypeError('offline');},()=>new Response('busy',{status:503}),()=>Response.json({crossings:[{kind:'over'}]}),()=>new Response('{}',{status:400})];
  let asked=0;const fetch0=globalThis.fetch;globalThis.fetch=async()=>answers[asked++]();t.after(()=>{globalThis.fetch=fetch0;});
  const {crossingsOf}=await import('../public/crossings.js');
  const line=[{lat:32.9,lng:-117},{lat:32.91,lng:-117}];
  assert.deepEqual((await crossingsOf(line)).list,[]);assert.deepEqual((await crossingsOf(line)).list,[]);
  assert.deepEqual((await crossingsOf(line)).list,[{kind:'over'}]);assert.deepEqual((await crossingsOf(line)).list,[{kind:'over'}]);assert.equal(asked,3);
  const other=[{lat:33,lng:-117},{lat:33.01,lng:-117}];
  assert.deepEqual((await crossingsOf(other)).list,[]);assert.deepEqual((await crossingsOf(other)).list,[]);assert.equal(asked,4);
});

test('the service worker tells the page which terrain tile was a stand-in, and keeps it out of storage',async()=>{
  const listeners=[],messages=[],stored=[],origin='https://pi.example';
  const cache={match:async()=>null,put:async(k)=>stored.push(k),keys:async()=>[],delete:async()=>{}};
  const self={location:{origin},addEventListener:(type,fn)=>{if(type==='fetch')listeners.push(fn);},clients:{matchAll:async()=>[{postMessage:v=>messages.push(v)}]}};
  let headers={'content-type':'image/png','x-terrain-stopgap':'1','cache-control':'private, max-age=600',date:new Date().toUTCString()};
  vm.runInNewContext(readFileSync(new URL('../public/sw.js',import.meta.url),'utf8'),{self,caches:{open:async()=>cache},URL,Headers,Response,setTimeout,clearTimeout,
    fetch:async()=>new Response('png',{headers})});
  const get=async path=>{let answer;const waits=[];for(const fn of listeners)fn({request:new Request(origin+path),respondWith:p=>answer=p,waitUntil:p=>waits.push(p)});
    const r=await answer;await Promise.all(waits);await new Promise(setImmediate);return r;};
  assert.equal(await (await get('/api/terrain-tile/14/2/3.png')).text(),'png');
  assert.deepEqual(JSON.parse(JSON.stringify(messages)),[{standIn:'14/2/3'}]);assert.deepEqual(stored,[]);
  headers={...headers,'x-terrain-stopgap':undefined,'cache-control':'private, max-age=86400'};delete headers['x-terrain-stopgap'];
  await get('/api/terrain-tile/14/2/4.png');assert.equal(messages.length,1);assert.equal(stored.length,1);
});

test('bulk Share reads no editor state, and Map settings scrolls to the Maps heading, not its own button',()=>{
  const shell=readFileSync(new URL('../public/shell.js',import.meta.url),'utf8'),html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
  const bulk=shell.slice(shell.indexOf("selectAction('Share'"),shell.indexOf("selectAction('Export'"));
  assert.ok(bulk.length>100);assert.doesNotMatch(bulk,/\beditor\b|routeLinks/);
  // The button carries the same data-section as its target and comes first in the page.
  const first=html.match(/<[^>]*data-section="maps"[^>]*>/)[0];assert.match(first,/data-open-page/);
  assert.ok(shell.includes('[data-section="${b.dataset.section}"]:not([data-open-page])'));
});
