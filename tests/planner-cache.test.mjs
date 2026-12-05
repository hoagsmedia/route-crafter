import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {Offline} from '../public/offline.js';

test('snap storage preserves complete directional legs, isolates modes, expires and bounds writes',async()=>{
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
