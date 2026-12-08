import test from 'node:test';
import assert from 'node:assert/strict';
import {plannerSaveState,hasUnsavedChanges} from '../public/route-edit.js';
import {packStatus,packRetryAction,tileOutcome,routeDownloads,runRouteDownload} from '../public/packs.js';
import {closeMapPopovers,installControlHints,onNextFrame} from '../public/control-state.js';
import {groupCapacity} from '../public/live-group-core.js';
import {trimActivity,trimRange} from '../public/trim.js';

test('planner Save labels and availability follow the edit and acknowledgement',()=>{
  const state=changes=>plannerSaveState({points:2,name:'Trail',...changes});
  for(const [changes,label,enabled] of [
    [{},'Saved',false],[{dirty:true},'Save',true],[{draft:true},'Finalize draft',true],
    [{draft:true,dirty:true},'Finalize draft',true],[{saving:true,draft:true},'Saving…',false],
    [{suggest:true,dirty:true},'Send suggestion',true],[{suggest:true,sent:true,dirty:true},'Suggestion sent',false],
  ]){
    const s=state(changes);assert.equal(s.label,label);assert.equal(!s.reason,enabled);
  }
  for(const points of [0,1])assert.match(state({points,draft:true}).reason,/two route points/);
  assert.match(state({dirty:true,routing:true}).reason,/calculation/);
  assert.match(state({dirty:true,removing:true}).reason,/removed/);
  assert.match(state({dirty:true,name:'  '}).reason,/name/);
});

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

test('a burst of edits compares only the latest geometry on the next frame',()=>{
  const frames=[],results=[],saved={points:[{lat:1,lng:2}]};
  const compare=onNextFrame(doc=>results.push(hasUnsavedChanges(doc,saved)),callback=>frames.push(callback));
  compare({points:[]});compare(saved);
  assert.equal(frames.length,1);assert.deepEqual(results,[]);
  frames.shift()();assert.deepEqual(results,[false]);
  compare({points:[]});frames.shift()();assert.deepEqual(results,[false,true]);
});

test('disabled hints require a short single-finger tap with less than 10 px of travel',()=>{
  const listeners={},hints=[];
  let dragging=false;
  const control={disabled:true,isConnected:true,dataset:{reason:'Add a point'},closest:selector=>selector==='[data-reason]'||dragging?control:null};
  installControlHints(reason=>hints.push(reason),{addEventListener:(type,fn)=>{listeners[type]=fn;}});
  const touch=(x,id=0)=>({clientX:x,clientY:0,identifier:id});
  const send=(type,timeStamp,touches,changedTouches=touches)=>listeners[type]({target:control,timeStamp,touches,changedTouches});
  const start=()=>send('touchstart',0,[touch(0)]),end=(x=0,ms=100)=>send('touchend',ms,[],[touch(x)]);
  start();assert.deepEqual(hints,[]);end(9,499);assert.deepEqual(hints,['Add a point']);
  start();end(10);start();end(0,500);
  start();send('touchmove',10,[touch(15)]);end();
  start();dragging=true;send('touchmove',10,[touch(6)]);dragging=false;end(6);
  start();send('scroll',20,[]);end();
  start();send('touchcancel',20,[]);end();
  start();send('touchstart',20,[touch(0),touch(1,1)]);end();
  start();send('touchend',100,[],[touch(0,1)]);
  assert.deepEqual(hints,['Add a point']);
});

test('member and open invitation limits are independent',()=>{
  const capacity=(members,invites)=>groupCapacity({members:Array(members),invites:Array(invites)});
  assert.deepEqual(capacity(29,29),{memberReason:'',inviteReason:''});
  assert.equal(capacity(29,30).memberReason,'');assert.match(capacity(29,30).inviteReason,/invitation/);
  assert.match(capacity(30,0).memberReason,/30 members/);assert.match(capacity(30,0).inviteReason,/30 members/);
});

test('trim previews and writes use the same recorded endpoints',()=>{
  const item={points:Array.from({length:8},(_,i)=>({lat:i,lng:0})),assumed:[{from:1,to:5}]};
  assert.match(trimRange(item,0,7).reason,/Move an endpoint/);
  assert.throws(()=>trimActivity(item,0,7),/Move an endpoint/);
  assert.deepEqual(trimRange(item,2,7),{from:5,to:7,reason:''});
  assert.deepEqual(trimActivity(item,2,7).points,item.points.slice(5));
  assert.match(trimRange(item,2,4).reason,/two recorded points/);
  assert.throws(()=>trimActivity(item,2,4),/two recorded points/);
});

test('repair reuses the installed manifest and requests only its missing tiles',async t=>{
  const {downloadPack}=await import('../public/packs.js');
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

test('suggestion dirtiness follows the proposal fields, including waypoint names',()=>{
  const points=[{lat:1,lng:2},{lat:2,lng:3}],saved={name:'Trail',notes:'',points,checkpoints:[{lat:1,lng:2,name:'Camp'}]};
  const open={...saved,canSuggest:true,notes:'Earlier editor change',checkpoints:[{name:'Camp',lng:2,lat:1}]};
  const fields=['points','checkpoints','routing'];
  assert.equal(hasUnsavedChanges(open,saved,fields),false);
  assert.equal(hasUnsavedChanges({...open,canSuggest:false},saved),true);
  assert.equal(hasUnsavedChanges({...open,checkpoints:[{...open.checkpoints[0],name:'Water'}]},saved,fields),true);
});

test('Escape returns focus to the open map popover’s button, while pointer dismissal leaves focus alone',()=>{
  const controls=['mode','layers'].map(id=>[{setAttribute(key,value){this[key]=value;},focus(){this.focused=true;}},{id,hidden:id==='mode'}]);
  const [[mode],[layers,panel]]=controls;
  assert.equal(closeMapPopovers(controls,{except:panel}),false);
  assert.equal(closeMapPopovers(controls,{restoreFocus:true}),true);
  assert.equal(panel.hidden,true);
  assert.equal(layers['aria-expanded'],'false');
  assert.equal(layers.focused,true);
  assert.equal(mode.focused,undefined);
  panel.hidden=false;layers.focused=false;
  assert.equal(closeMapPopovers(controls),true);
  assert.equal(layers.focused,false);
});
