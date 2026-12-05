import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

// Run the real service worker against a fake cache, network and clock.
function worker(){
  const listeners={},stored=new Map(),timers=[],net={};
  const cache={put:async(request,response)=>{stored.set(new URL(request.url).pathname,response);},addAll:async()=>{}};
  const context=vm.createContext({URL,Promise,self:{location:{origin:'https://pi.example'},addEventListener:(type,fn)=>{listeners[type]=fn;},skipWaiting(){},clients:{claim(){}}},
    caches:{open:async()=>cache,match:async path=>stored.get(path),keys:async()=>[]},
    fetch:()=>new Promise((resolve,reject)=>Object.assign(net,{resolve,reject})),setTimeout:(fn,ms)=>timers.push({fn,ms})});
  vm.runInContext(readFileSync(join(import.meta.dirname,'../public/sw.js'),'utf8'),context);
  const request=(path,method='GET')=>{let answer;const pending=[];listeners.fetch({request:{url:'https://pi.example'+path,method},respondWith:p=>{answer=p;},waitUntil:p=>pending.push(p)});return {answer,pending};};
  const response=(body,ok=true)=>({ok,body,clone(){return response(body,ok);}});
  return {request,response,stored,net,elapse:()=>timers.splice(0).forEach(t=>t.fn()),timers};
}

test('the shell is network-first, and falls back to the cached copy on failure, an error page, or a stalled connection',async()=>{
  const sw=worker();
  // Fresh network copy wins and refreshes the cache.
  let r=sw.request('/app.js');sw.net.resolve(sw.response('v2'));assert.equal((await r.answer).body,'v2');await Promise.all(r.pending);assert.equal(sw.stored.get('/app.js').body,'v2');
  // Offline: cached copy.
  r=sw.request('/app.js');sw.net.reject(new TypeError('offline'));assert.equal((await r.answer).body,'v2');
  // Proxy error page while the service restarts: cached copy, and the error page is not cached.
  r=sw.request('/app.js');sw.net.resolve(sw.response('bad gateway',false));assert.equal((await r.answer).body,'v2');assert.equal(sw.stored.get('/app.js').body,'v2');
  // Weak signal: nothing arrives, so after the 4 s timer the cached copy opens; the late download still updates the cache.
  r=sw.request('/app.js');assert.equal(sw.timers.at(-1).ms,4000);sw.elapse();assert.equal((await r.answer).body,'v2');
  sw.net.resolve(sw.response('v3'));await Promise.all(r.pending);await new Promise(setImmediate);assert.equal(sw.stored.get('/app.js').body,'v3');
  // Nothing cached yet: keep waiting for the network rather than failing at 4 s.
  r=sw.request('/tools.js');sw.elapse();await new Promise(setImmediate);sw.net.resolve(sw.response('tools'));assert.equal((await r.answer).body,'tools');
  // Requests outside the shell (the API, other origins, writes) are left alone.
  assert.equal(sw.request('/api/routes').answer,undefined);assert.equal(sw.request('/app.js','POST').answer,undefined);
});

test('upgrading the shell keeps explicit packs and bounds the legacy map-asset cache',async()=>{
  const pack='route-crafter-tiles-v2',assets='route-crafter-map-assets-v1',previous='route-crafter-shell-v320';
  const names=new Set([pack,assets,previous,'route-crafter-terrain-v1']),tiles=new Set(Array.from({length:400},(_,i)=>i));
  const events={};let shell,shellFiles,claimed=false;
  const caches={keys:async()=>[...names],delete:async k=>names.delete(k),open:async k=>{
    names.add(k);return k.startsWith('route-crafter-shell-')?{addAll:async files=>{shell=k;shellFiles=files;}}:{keys:async()=>[...tiles],delete:async tile=>tiles.delete(tile)};
  }};
  vm.runInNewContext(readFileSync(join(import.meta.dirname,'../public/sw.js'),'utf8'),{caches,self:{addEventListener:(k,fn)=>{events[k]=fn;},skipWaiting(){},clients:{claim(){claimed=true;}}}});
  for(const name of ['install','activate']){let job;events[name]({waitUntil:p=>{job=p;}});await job;}
  assert.notEqual(shell,previous);assert.deepEqual(names,new Set([shell,pack,assets]));assert.ok(claimed);assert.ok(shellFiles.includes('/contour-cache.js'));
  assert.ok(tiles.size<=384);assert.ok(!tiles.has(0));assert.ok(tiles.has(399));
});

test('failed tile fetches keep their offline fallback and only send a throttled, URL-free hint',async()=>{
  const listeners=[],messages=[],origin='https://pi.example',saved=new Response('saved aerial');
  const caches={open:async()=>({match:async key=>key===origin+'/api/imagery-tile/4/2/1.webp'?saved:null})};
  const self={location:{origin},addEventListener:(type,fn)=>{if(type==='fetch')listeners.push(fn);},
    clients:{matchAll:async()=>[{postMessage:value=>messages.push(value)}]}};
  vm.runInNewContext(readFileSync(new URL('../public/sw.js',import.meta.url),'utf8'),{
    self,caches,URL,setTimeout,clearTimeout,fetch:async()=>{throw new TypeError('network');}
  });
  const request=new Request('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/4/1/2');
  for(let i=0;i<2;i++){
    let answer;const waits=[];
    for(const fn of listeners)fn({request,respondWith:p=>answer=p,waitUntil:p=>waits.push(p)});
    assert.equal(await answer,saved);await Promise.all(waits);
  }
  assert.deepEqual(messages,['server-check']);
});
