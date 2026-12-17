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
  for(const path of ['/welcome','/welcome?return=%2F','/auth/open-share','/auth/google/start','/auth/google/callback','/auth/app/token','/auth/logout'])assert.equal(sw.request(path).answer,undefined);
  for(const response of [{status:302},{type:'opaqueredirect'},{ok:true,redirected:true}]){
    r=sw.request('/');sw.net.resolve(response);
    assert.equal(await r.answer,response);assert.equal(sw.stored.has('/'),false);
  }
  for(const status of [401,403]){
    r=sw.request('/app.js');sw.net.resolve({status});assert.equal((await r.answer).status,status);
  }
  assert.equal(sw.request('/api/routes').answer,undefined);assert.equal(sw.request('/app.js','POST').answer,undefined);
});

test('upgrading the shell keeps explicit packs and bounds the legacy map-asset cache',async()=>{
  const pack='route-crafter-tiles-v2',assets='route-crafter-map-assets-v1',previous='route-crafter-shell-v320';
  const names=new Set([pack,assets,previous,'route-crafter-terrain-v1']),tiles=new Set(Array.from({length:400},(_,i)=>i));
  const events={};let shell,shellFiles,claimed=false;
  const caches={keys:async()=>[...names],delete:async k=>names.delete(k),open:async k=>{
    names.add(k);return k.startsWith('route-crafter-shell-')?{addAll:async files=>{shell=k;shellFiles=files;}}:{keys:async()=>[...tiles],delete:async tile=>tiles.delete(tile)};
  }};
  vm.runInNewContext(readFileSync(join(import.meta.dirname,'../public/sw.js'),'utf8'),{caches,Request,URL,self:{location:{origin:'https://pi.example'},addEventListener:(k,fn)=>{events[k]=fn;},skipWaiting(){},clients:{claim(){claimed=true;}}}});
  for(const name of ['install','activate']){let job;events[name]({waitUntil:p=>{job=p;}});await job;}
  assert.notEqual(shell,previous);assert.deepEqual(names,new Set([shell,pack,assets]));assert.ok(claimed);assert.ok(shellFiles.some(r=>new URL(r.url).pathname==='/contour-cache.js'));assert.ok(shellFiles.every(r=>r.redirect==='error'));
  assert.ok(shellFiles.every(r=>!/^\/(welcome$|auth\/)/.test(new URL(r.url).pathname)));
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

test('runtime map cache honors pack priority, freshness, stopgaps, quotas and the tile allowlist',async()=>{
  const origin='https://pi.example',stores=new Map(),listeners=[];
  const caches={open:async name=>{
    if(!stores.has(name))stores.set(name,new Map());const store=stores.get(name);
    return {match:async k=>store.get(k)?.clone(),keys:async()=>[...store.keys()],delete:async k=>store.delete(k),put:async(k,v)=>store.set(k,v)};
  }};
  let calls=0,extra={},payload='network',status=200;
  const response=(value='network')=>new Response(status===204?null:value,{status,headers:{'content-type':'image/png','cache-control':'private, max-age=100','date':new Date().toUTCString(),...extra}});
  vm.runInNewContext(readFileSync(new URL('../public/sw.js',import.meta.url),'utf8'),{URL,Response,Headers,caches,setTimeout,clearTimeout,fetch:async()=>{calls++;return response(payload);},self:{location:{origin},addEventListener:(k,fn)=>{if(k==='fetch')listeners.push(fn);}}});
  const tile='/api/terrain-tile/12/10/',request=async(path,method='GET',headers={})=>{let answer;const waits=[];
    for(const fn of listeners)fn({request:{method,url:new URL(path,origin).href,headers:new Headers(headers)},respondWith:p=>answer=p,waitUntil:p=>waits.push(p)});
    const body=await (await answer)?.text();await Promise.all(waits);return body;};
  await request(tile+'0.png');await request(tile+'0.png');assert.equal(calls,1);
  const cache=stores.get('route-crafter-map-assets-v1');assert.equal(cache.size,1);
  extra={date:new Date(0).toUTCString()};cache.set(origin+tile+'0.png',response('expired'));
  extra={'x-terrain-stopgap':'1'};await request(tile+'0.png');await request(tile+'0.png');assert.equal(calls,3);
  extra={};await Promise.all(Array.from({length:400},(_,i)=>request(tile+i+'.png')));assert.ok(cache.size<=384);assert.ok(cache.size>=350);
  assert.equal(cache.has(origin+tile+'0.png'),false);assert.ok(cache.has(origin+tile+'399.png'));
  stores.get('route-crafter-tiles-v2').set(origin+tile+'132.png',response('pack'));assert.equal(await request(tile+'132.png'),'pack');
  const vector='/api/basemap/14/1/2.mvt';extra={'content-type':'application/x-protobuf','cache-control':'private, max-age=10, stale-while-revalidate=100'};
  cache.set(origin+vector,new Response('old',{headers:{...extra,date:new Date(Date.now()-20000).toUTCString()}}));
  payload='new';assert.equal(await request(vector),'old');assert.equal(await request(vector),'new');
  status=204;const empty='/api/trails/12/4/5.mvt',before=calls;
  await request(empty);await request(empty);assert.equal(calls,before+1);assert.equal(cache.get(origin+empty).status,204);
  status=200;payload='x'.repeat(512*1024+1);const large='/api/trails/12/4/6.mvt';await request(large);assert.ok(!cache.has(origin+large));
  extra={'content-type':'text/html'};payload='sign in';await request(large);assert.ok(!cache.has(origin+large));
  extra={'cache-control':'no-store','content-type':'application/json'};await request('/api/trails/outline.json');assert.ok(!cache.has(origin+'/api/trails/outline.json'));
  for(const path of ['/api/routes','/api/activities','/api/session','/api/route-activity','/api/snap','https://other.example/api/basemap/0/0/0.mvt','/api/basemap-assets/unrelated','/api/basemap/0/0/0.mvt?token=private'])assert.equal(await request(path),undefined);
  assert.equal(await request(tile+'1.png','POST'),undefined);
  assert.equal(await request(tile+'1.png','GET',{authorization:'Bearer fixture'}),undefined);
});
