import {test} from 'node:test';
import assert from 'node:assert/strict';
import {bookmarkIcon,bookmarkIconId,bookmarkIcons,bookmarkPin} from '../public/bookmark-icons.js';
import {validateMarkup} from '../lib/geo.mjs';
import {bookmarkAccount,bookmarkWrite,localBookmarks,replayBookmarks,sendBookmark} from '../public/bookmark-sync.js';

const original={id:'ridge',name:'Ridge',type:'waypoint',points:[{lat:36,lng:-118}],icon:'camp',updatedAt:'v1'};
const moved={lat:36.001,lng:-118.003};
test('all 24 trail icons survive validation and render distinct stroke paths, including the six legacy IDs',()=>{
  const ids=Object.keys(bookmarkIcons);
  assert.equal(ids.length,24);
  assert.equal(new Set(ids.map(bookmarkIcon)).size,24);
  for(const id of ['flag','camp','water','view','parking','danger'])assert.ok(ids.includes(id));
  for(const id of ids){
    assert.equal(validateMarkup({...original,icon:id}).icon,id);
    assert.match(bookmarkIcon(id),/viewBox="0 0 24 24".*stroke="currentColor" stroke-width="2"/);
    assert.ok(bookmarkPin({icon:id,color:'#123456'}).includes('fill="#123456"'));
  }
});

test('old, missing and unrecognized icon data fall back to flag safely',()=>{
  for(const icon of [undefined,null,'','constructor','__proto__',{},'unknown']){
    assert.equal(bookmarkIconId(icon),'flag');
    assert.equal(validateMarkup({...original,icon}).icon,'flag');
    assert.equal(bookmarkIcon(icon),bookmarkIcon('flag'));
  }
  assert.doesNotMatch(bookmarkPin({color:'" onload="bad'}),/onload/);
});

test('creating offline, moving, and undoing survive a reload and sync in order with the same bookmark ID',async()=>{
  const fresh={...original,pending:true};delete fresh.updatedAt;
  const create=bookmarkWrite(fresh,{}),[local]=localBookmarks([], [create]);
  const move=bookmarkWrite(local,{points:[moved]});
  const afterMove=localBookmarks([local],[create,move]);
  assert.equal(afterMove.length,1);assert.deepEqual(afterMove[0].points,[moved]);
  const undo=bookmarkWrite(afterMove[0],{points:fresh.points});
  assert.deepEqual(localBookmarks([],[create,move,undo])[0].points,fresh.points);
  let remote=null,puts=0;
  const api=async(path,method,body)=>{
    assert.equal(path,'markups/ridge');
    if(method==='GET')return remote;
    assert.equal(method,'PUT');
    if(!remote)assert.equal(body.createId,'ridge');
    else assert.equal(body.baseUpdatedAt,remote.updatedAt);
    assert.ok(!('queued' in body)&&!('pending' in body));
    return remote={...validateMarkup(body),id:'ridge',updatedAt:'v'+(++puts)};
  };
  for(const w of [create,move,undo])await sendBookmark(w,api,{},true);
  assert.equal(puts,3);assert.deepEqual(remote.points,fresh.points);
});

test('a queued drop preserves later metadata, tolerates a lost reply and detects a conflicting move',async()=>{
  const write=bookmarkWrite(original,{points:[moved]});
  let current={...original,name:'New name',updatedAt:'v2'},puts=0;
  const api=async(path,method,body)=>{
    if(method==='GET')return current;
    assert.equal(body.name,'New name');assert.equal(body.baseUpdatedAt,'v2');
    puts++;return current={...body,updatedAt:'v3'};
  };
  await sendBookmark(write,api,{},true);await sendBookmark(write,api,{},true);
  assert.equal(puts,1);
  current={...current,points:[{lat:4,lng:3}]};
  await assert.rejects(sendBookmark(write,api,{},true),{status:409});assert.equal(puts,1);
});

test('replay archives rejected writes, names each bookmark and continues with later writes',async t=>{
  const statuses=[400,403,404,409,422,429];
  const writes=[...statuses,200].map(status=>bookmarkWrite({id:'pin-'+status,name:'Camp '+status},{}));
  let pending=[...writes];
  const messages=[],saved=[],failed=new Map();
  globalThis.localStorage={getItem:()=>null,setItem:(key,value)=>failed.set(key,JSON.parse(value))};
  t.after(()=>{delete globalThis.localStorage;});
  const api=async(path,method,body)=>{
    const status=Number(body.id.slice(4));
    if(status!==200)throw Object.assign(Error('Rejected'),{status,body:{error:'Rejected'}});
    saved.push(body.id);
  };
  await replayBookmarks(writes,{api,account:bookmarkAccount(''),queueMarkup:(_,run)=>run(),
    offline:{updateBookmarkWrites:change=>{pending=change(pending);}},toast:s=>messages.push(s)});
  assert.deepEqual(pending,[]);assert.deepEqual(saved,['pin-200']);
  assert.deepEqual([...failed.values()],writes.slice(0,-1));
  for(const key of failed.keys())assert.match(key,/failed/);
  assert.deepEqual(messages,statuses.map(s=>'Camp '+s+' could not sync. Rejected'));
});

test('identity and transient replay failures preserve write order and return control to refresh',async()=>{
  const writes=[bookmarkWrite(original,{points:[moved]}),bookmarkWrite({...original,id:'second'}, {})];
  for(const error of [Object.assign(Error(),{status:401}),
    Object.assign(Error(),{status:409,body:{error:'The Tailscale account changed during this sync.'}}),
    Object.assign(Error(),{status:503}),new TypeError('offline')]){
    const attempts=[];
    const result=await replayBookmarks(writes,{api:async path=>{attempts.push(path);throw error;},
      queueMarkup:(_,run)=>run(),offline:{updateBookmarkWrites:assert.fail},toast:assert.fail});
    assert.equal(result,error);assert.deepEqual(attempts,['markups/ridge']);
  }
});

test('touch and mouse distinguish a tap, pan, pinch, stationary hold and deliberate drop',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  globalThis.document=new EventTarget();globalThis.window=new EventTarget();
  t.after(()=>{delete globalThis.document;delete globalThis.window;});
  const {bookmarkPins}=await import('../public/bookmark-pins.js');
  class Element extends EventTarget{
    isConnected=true;classList={add(){},remove(){}};setAttribute(){}toggleAttribute(){}
    setPointerCapture(id){this.capture=id;}hasPointerCapture(id){return this.capture===id;}
    releasePointerCapture(){this.capture=null;}
  }
  document.createElement=()=>new Element();
  const markers=[],drops=[],opens=[],aim=[];
  class Marker{
    constructor({element}){this.el=element;markers.push(this);}
    setLngLat(p){this.p=p;return this;}getLngLat(){return this.p;}
    addTo(){return this;}remove(){this.el.isConnected=false;}
  }
  let pan=true;
  const scene={dragPan:{isEnabled:()=>pan,disable(){pan=false;},enable(){pan=true;}},
    project:p=>({x:p.lng+200,y:100-p.lat}),
    unproject:([x,y])=>({wrap:()=>({lng:x-200,lat:100-y})}),
    getCanvas:()=>({getBoundingClientRect:()=>({top:0,left:0,width:320,height:400})})};
  const render=bookmarkPins(Marker,scene,()=>({show:p=>aim.push(p),hide:()=>aim.push(null)}),i=>opens.push(i),(_,at)=>drops.push(at));
  for(const pointerType of ['touch','mouse']){
    render([original]);const marker=markers[0];
    const fire=(type,target,x=82,y=60,id=1)=>target.dispatchEvent(Object.assign(new Event(type),{pointerType,isPrimary:id===1,pointerId:id,button:0,clientX:x,clientY:y,detail:1}));
    const n=drops.length,opened=opens.length;
    for(const type of ['mousedown','touchstart']){
      const event=new Event(type,{bubbles:true,cancelable:true});
      const stop=t.mock.method(event,'stopPropagation');
      marker.el.dispatchEvent(event);assert.equal(stop.mock.callCount(),0);assert.equal(event.defaultPrevented,false);
    }
    fire('pointerdown',marker.el);fire('pointermove',window,91);fire('pointerup',window,91);fire('click',marker.el);
    assert.equal(opens.at(-1),original);assert.equal(opens.length,opened+1);assert.equal(drops.length,n);
    fire('pointerdown',marker.el);fire('pointermove',window,91);t.mock.timers.tick(300);
    assert.equal(pan,true);fire('pointermove',window,100);fire('pointerup',window);fire('click',marker.el);
    assert.equal(opens.length,opened+1);assert.equal(drops.length,n);
    fire('pointerdown',marker.el);fire('pointerdown',window,100,60,2);t.mock.timers.tick(300);
    assert.equal(pan,true);assert.ok(!marker.el.capture);fire('pointerup',window);fire('click',marker.el);
    assert.equal(opens.length,opened+1);
    fire('pointerdown',marker.el);t.mock.timers.tick(300);fire('pointermove',window,100);
    fire('pointerdown',window,112,60,2);
    assert.equal(pan,true);assert.equal(marker.el.capture,null);assert.deepEqual(marker.p,original.points[0]);
    assert.equal(drops.length,n);
    for(const dx of [0,4,6]){
      fire('pointerdown',marker.el);t.mock.timers.tick(300);
      assert.equal(pan,false);assert.equal(marker.el.capture,1);
      assert.deepEqual(aim.at(-1),scene.project(original.points[0]));assert.deepEqual(marker.p,original.points[0]);
      if(dx)fire('pointermove',window,105,80);
      fire('pointerup',window,82+dx,60);fire('click',marker.el);
      assert.deepEqual(marker.p,original.points[0]);assert.equal(drops.length,n);assert.equal(opens.length,opened+1);
      assert.equal(pan,true);assert.equal(marker.el.capture,null);
    }
    fire('pointerdown',marker.el);t.mock.timers.tick(300);
    fire('pointermove',window,92,80);
    assert.deepEqual(aim.at(-1),scene.project(marker.p));assert.deepEqual(aim.at(-1),{x:92,y:84});
    render([{...original,name:'Renamed'}]);assert.equal(markers.length,1);
    fire('pointerup',window,96,85);
    assert.deepEqual(drops.at(-1),{lng:-104,lat:11});assert.equal(drops.length,n+1);
    assert.equal(aim.at(-1),null);
    fire('pointerdown',marker.el);t.mock.timers.tick(300);fire('pointercancel',window);
    assert.deepEqual(marker.p,original.points[0]);assert.equal(drops.length,n+1);
  }
  for(const restricted of [{sharedBy:'another person'},{readOnly:true},{canEdit:false}]){
    render([]);render([{...original,...restricted}]);
    markers.at(-1).el.dispatchEvent(Object.assign(new Event('pointerdown'),{pointerId:1,pointerType:'touch',button:0,isPrimary:true}));
    t.mock.timers.tick(400);assert.equal(aim.at(-1),null);
  }
  render([]);
});

test('offline create, release and Undo replay against the markup API without duplicating or resurrecting a pin',async t=>{
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {openPlanner}=await import('./support/planner.mjs');
  const dir=await mkdtemp(join(tmpdir(),'rc-bookmarks-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'development',HOST:'127.0.0.1',PROXY_PORT:'',SOCKET_PATH:'',LIDAR_URLS:''});
  const request=await openPlanner();
  const api=async(path,method='GET',body,{headers}={})=>{
    const res=await request('/api/'+path,body,Object.fromEntries(new Headers(headers)),method);
    const data=JSON.parse(res.bytes);
    if(res.status!==200)throw Object.assign(Error(data.error),{status:res.status});
    return data;
  };
  const {updatedAt,...fresh}=original;
  const create=bookmarkWrite({...fresh,icon:'waterfall'},{}),local=localBookmarks([],[create])[0];
  const move=bookmarkWrite(local,{points:[moved]});
  const undo=bookmarkWrite({...local,points:[moved]},{points:fresh.points});
  assert.deepEqual(bookmarkAccount('').headers,{});
  assert.deepEqual(bookmarkAccount('developer@localhost').headers,{'X-RC-Account':'developer@localhost'});
  const replay=w=>sendBookmark(w,api,bookmarkAccount('developer@localhost'),true);
  await sendBookmark(create,api,bookmarkAccount(''),true);await replay(move);await replay(move);
  let list=await api('markups');assert.equal(list.length,1);
  assert.deepEqual(list[0].points,[moved]);assert.equal(list[0].icon,'waterfall');
  await replay(undo);list=await api('markups');assert.equal(list.length,1);assert.deepEqual(list[0].points,fresh.points);
  await api('markups/'+fresh.id,'DELETE');
  await assert.rejects(replay(create),{status:409});assert.deepEqual(await api('markups'),[]);
});

test('clearing downloaded trip data preserves rejected bookmark photos archived in IndexedDB',async t=>{
  const {Offline}=await import('../public/offline.js');
  const write=bookmarkWrite(original,{photo:'photo data'}),map={cacheName:'old-tiles'};
  const rows=new Map([['basemap',map],['routes',[]],['bookmark-writes',[write]]]);
  globalThis.localStorage={getItem:()=>null,setItem(){throw Error('Quota exceeded');}};
  t.after(()=>{delete globalThis.localStorage;});
  const offline={saveJSON:(k,v)=>rows.set(k,v),updateBookmarkWrites:change=>rows.set('bookmark-writes',change(rows.get('bookmark-writes')))};
  await replayBookmarks([write],{api:async()=>{throw Object.assign(Error('Conflict'),{status:409});},queueMarkup:(_,run)=>run(),offline,toast(){}});
  const archived=[...rows.keys()].find(key=>key.includes('bookmark-failed-'));
  assert.deepEqual(rows.get(archived),write);
  rows.set('bookmark-writes',[bookmarkWrite(original,{name:'New edit'})]);
  // Run requests in transaction order, including new requests queued by success handlers.
  const queue=[],request=read=>{const req={};queue.push(()=>{req.result=read();req.onsuccess?.();});return req;};
  const store={get:k=>request(()=>rows.get(k)),getAllKeys:()=>request(()=>[...rows.keys()]),
    clear:()=>request(()=>rows.clear()),put:(v,k)=>request(()=>rows.set(k,v)),delete:k=>request(()=>rows.delete(k))};
  const tx={objectStore:()=>store};offline.db={transaction(){setImmediate(()=>{while(queue.length)queue.shift()();tx.oncomplete();});return tx;}};
  assert.deepEqual(await Offline.prototype.changeBasemap.call(offline,null),map);
  assert.deepEqual([...rows.keys()].sort(),[archived,'bookmark-writes'].sort());
  assert.deepEqual(rows.get(archived),write);assert.equal(rows.get('bookmark-writes')[0].patch.name,'New edit');
});
