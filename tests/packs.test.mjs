import test from 'node:test';
import assert from 'node:assert/strict';
import {downloadPack,sweepPackTiles,packStatus,packRetryAction,tileOutcome,routeDownloads,runRouteDownload} from '../public/packs.js';

test('route and phone packs tolerate up to 2% missing while Offline offers every retry',()=>{
  const version='2026-11-20',pack={v:2,tiles:100,failed:0,routeUpdatedAt:version};
  assert.equal(packStatus(pack,version),'complete');
  assert.equal(packRetryAction(pack),'');
  for(const failed of [1,2,3,50,100]){
    const missing={...pack,failed};
    assert.equal(packStatus(missing,version),failed<=2?'complete':'partial');
    assert.equal(packRetryAction(missing),'Retry missing tiles');
  }
  assert.equal(packStatus({...pack,tiles:49,failed:1}),'partial');
  assert.equal(packStatus({...pack,failed:undefined},version),'partial');
  assert.equal(packStatus({...pack,tiles:0},version),'partial');
  assert.equal(packStatus({...pack,v:1},version),'update');
  assert.equal(packStatus(pack,'2026-11-21'),'update');
  assert.equal(packStatus({...pack,removed:true},version),'download');
  assert.equal(packStatus(null,version),'download');
});

test('route downloads have one progress state through re-entry, stop, failure and retry',async t=>{
  globalThis.window=new EventTarget();t.after(()=>delete globalThis.window);
  const id='ridge',seen=[],started=Promise.withResolvers(),controller=new AbortController();
  window.addEventListener('route-pack-progress',e=>seen.push([e.detail.id,routeDownloads.get(id)?.pct]));
  const first=runRouteDownload(id,'Ridge',controller,async progress=>{
    progress(1,4);started.resolve();await new Promise((_,reject)=>controller.signal.addEventListener('abort',()=>reject(controller.signal.reason),{once:true}));
  });
  await started.promise;
  await assert.rejects(runRouteDownload(id,'Ridge',new AbortController(),()=>assert.fail()),/already downloading/);
  assert.equal(routeDownloads.get(id).controller,controller);
  controller.abort();await assert.rejects(first,{name:'AbortError'});
  await assert.rejects(runRouteDownload(id,'Ridge',new AbortController(),()=>{throw Error('Storage full');}),/Storage full/);
  assert.equal(await runRouteDownload(id,'Ridge',new AbortController(),progress=>{progress(4,4);return 'saved';}),'saved');
  assert.deepEqual(seen.map(([key,pct])=>{assert.equal(key,id);return pct;}),[0,.25,undefined,0,undefined,0,1,undefined]);
});

test('empty and out-of-coverage responses are permanent gaps, stand-ins and service errors are retryable',()=>{
  for(const status of [404,204,200])assert.equal(tileOutcome(new Response(null,{status}),0),'absent');
  assert.equal(tileOutcome(new Response(null,{status:404}),30),'absent');
  assert.equal(tileOutcome(new Response(null,{status:503}),0),'retry');
  for(const header of ['x-rc-scaled','x-terrain-stopgap']){
    assert.equal(tileOutcome(new Response('tile',{headers:{'content-type':'image/png',[header]:'1'}}),4),'stand-in');
  }
  assert.equal(tileOutcome(new Response('tile',{headers:{'content-type':'image/png'}}),4),'save');
});

test('repair reuses the installed manifest and requests only its missing tiles',async t=>{
  const origin='https://route.example',urls=Array.from({length:50},(_,i)=>origin+'/api/basemap/8/0/'+i+'.mvt');
  const [missing,sea,outside,...hits]=urls;
  const area={bounds:{s:37.7,n:37.701,w:-119.5,e:-119.499}};
  const installed={id:'local',v:2,name:'Trail',notes:'',area,bounds:area.bounds,layers:['topo'],urls,tiles:50,failed:3,savedAt:'yesterday',net:true};
  const tile=()=>new Response('tile',{headers:{'content-type':'application/x-protobuf'}});
  const cache=new Map(hits.map(url=>[url,tile()])),requests=[];let published=installed,offline=true;
  t.mock.method(globalThis,'fetch',async url=>{
    if(url==='/api/elevation-weather/pack')return new Response(null,{status:503});
    requests.push(url);
    if(url===sea||url===outside)return new Response(null,{status:url===sea?204:404});
    if(offline)throw new TypeError('Network unavailable');
    return tile();
  });
  const db={close(){},transaction(){
    const tx={objectStore:()=>({
      get(){const req={result:published};queueMicrotask(()=>{req.onsuccess();tx.oncomplete();});return req;},
      put(pack){published=pack;}
    })};return tx;
  }};
  const globals={window:new EventTarget(),location:{origin},
    caches:{open:async()=>({match:async key=>cache.get(key),put:async(key,value)=>cache.set(key,value)})},
    indexedDB:{open(){const req={result:db};queueMicrotask(()=>req.onsuccess());return req;}}};
  for(const [key,v] of Object.entries(globals)){globalThis[key]=v;t.after(()=>delete globalThis[key]);}
  const partial=await downloadPack({...installed,previous:installed});
  assert.equal(partial.failed,1);assert.equal(packStatus(partial),'complete');
  assert.equal(packRetryAction(partial),'Retry missing tiles');
  assert.deepEqual(requests.sort(),[missing,missing,sea,outside].sort());
  requests.length=0;offline=false;
  const saved=await downloadPack({...partial,previous:partial});
  assert.equal(saved,published);assert.equal(saved.failed,0);assert.deepEqual(requests,[missing]);
  assert.deepEqual(saved.urls,installed.urls);assert.equal(cache.size,48);assert.equal(saved.id,installed.id);
});

test('full sweep waits for every account and preserves shared and relative URLs',async t=>{
  globalThis.location={origin:'https://home.example'};t.after(()=>delete globalThis.location);
  const urls=['a','b','orphan'].map(path=>new Request(location.origin+'/'+path));
  const removed=[],cache={keys:async()=>urls,delete:r=>removed.push(r.url)};
  const lists={names:async()=>['a','b'],read:async name=>[{urls:name==='a'?['/a']:['/a','/b']}]};
  await sweepPackTiles(cache,lists);
  assert.deepEqual(removed,[urls[2].url]);removed.length=0;
  for(const bad of [()=>[{}],()=>{throw Error('unreadable');}]){
    await sweepPackTiles(cache,{...lists,read:n=>n==='b'?bad():lists.read(n)}).catch(()=>{});
    assert.deepEqual(removed,[]);
  }
});
