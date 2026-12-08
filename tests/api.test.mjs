import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {distance} from '../lib/geo.mjs';
import {DatabaseSync} from 'node:sqlite';
import {PNG} from 'pngjs';
const dir=mkdtempSync(join(tmpdir(),'route-crafter-test-'));
const token='test-only-access-token-0123456789';
const port=23000+Math.floor(Math.random()*10000),base=`http://127.0.0.1:${port}`;
let server;
async function start(){server=spawn(process.execPath,['server.mjs'],{cwd:join(import.meta.dirname,'..'),env:{...process.env,AUTH_MODE:'token',PORT:String(port),DATA_DIR:dir,ACCESS_TOKEN:token,
  RIDB_DIR:join(import.meta.dirname,'fixtures/ridb'),RIDB_TRAILS:join(dir,'trails.geojson'),WILDERNESS_FILE:join(dir,'wilderness.geojson'),OSM_FIXTURE:join(import.meta.dirname,'fixtures/network.json')},stdio:['ignore','pipe','pipe']});await Promise.race([once(server.stdout,'data'),once(server,'exit').then(([c])=>{throw Error('Server exited '+c);})]);}
before(start);
after(async()=>{server.kill();await once(server,'exit');rmSync(dir,{recursive:true,force:true});});
const request=(path,method='GET',body,headers={})=>fetch(base+'/api/'+path,{method,headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{}),...headers},...(body?{body:JSON.stringify(body)}:{})});
const login=(value,origin=base)=>fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json',Origin:origin},body:JSON.stringify({token:value})});
const route={name:'Test ridge',points:[{lat:37.74,lng:-119.57},{lat:37.75,lng:-119.58}],checkpoints:[{lat:37.745,lng:-119.575,name:'Water'}]};
test('API rejects unauthenticated and cross-origin requests',async()=>{
  const denied=await fetch(base+'/api/routes');
  assert.equal(denied.status,401);
  assert.equal((await denied.json()).auth,'token');
  assert.equal((await request('routes','POST',route,{Origin:'https://other.example'})).status,403);
  assert.equal((await login('wrong')).status,401);
});
test('browser session can authenticate and end its cookie',async()=>{
  for(const origin of [base,base.replace('http:','https:')]){
    const res=await login(token,origin);
    assert.equal(res.status,200);
    const [cookie,...attributes]=res.headers.get('set-cookie').split('; ');
    assert.match(cookie,/^rc_session=.+$/);
    for(const required of ['HttpOnly','SameSite=Strict','Path=/'])assert.ok(attributes.includes(required),required);
    assert.equal(attributes.includes('Secure'),origin.startsWith('https:'));
    assert.equal((await fetch(base+'/api/routes',{headers:{Cookie:cookie}})).status,200);
    const logout=await fetch(base+'/api/logout',{method:'POST',headers:{Cookie:cookie}});
    assert.equal(logout.status,200);
    const [cleared,...expiry]=logout.headers.get('set-cookie').split('; ');
    assert.equal(cleared,'rc_session=');
    assert.ok(expiry.includes('Path=/')&&expiry.includes('Max-Age=0'));
  }
});
test('token login requires POST and limits the body to 4096 bytes',async()=>{
  const res=await request('login');
  assert.equal(res.status,405);
  assert.equal(res.headers.get('allow'),'POST');
  assert.match((await res.json()).error,/POST.*access token/);
  assert.equal((await login('x'.repeat(4097-JSON.stringify({token:''}).length))).status,413);
});
test('login and Bearer failures share a lockout while an existing cookie keeps working',async t=>{
  t.after(async()=>{server.kill();await once(server,'exit');await start();});
  const res=await login(token);
  assert.equal(res.status,200);
  const cookie=res.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('session')).status,200);
  for(let i=0;i<5;i++){
    assert.equal((await login('wrong')).status,401);
    assert.equal((await request('session','GET',undefined,{Authorization:'Bearer wrong'})).status,401);
  }
  assert.equal((await login(token)).status,429);
  assert.equal((await request('session')).status,429);
  assert.equal((await fetch(base+'/api/session',{headers:{Cookie:cookie}})).status,200);
  assert.equal((await request('session','GET',undefined,{Cookie:cookie,Authorization:'Bearer wrong'})).status,200);
  assert.equal((await request('session')).status,429);
});
test('route edits persist through a server restart, and recorded tracks stay separate',async()=>{
  const res=await request('routes','POST',route);assert.equal(res.status,200);const saved=await res.json();assert.ok(saved.distance>1000);
  const updated=await request('routes/'+saved.id,'PUT',{...saved,name:'Renamed ridge'});assert.equal(updated.status,200);
  const activity={...route,startedAt:'2026-11-13T10:00:00Z',endedAt:'2026-11-13T11:00:00Z',source:'ios',routeId:saved.id};
  assert.equal((await request('activities/stable-ios-id','PUT',activity)).status,200);
  assert.equal((await request('activities/stable-ios-id','PUT',activity)).status,200);
  assert.equal((await (await request('activities')).json()).length,1);
  const original=await (await request('activities/stable-ios-id')).json();
  server.kill();await once(server,'exit');
  const legacy=new DatabaseSync(join(dir,'routes.sqlite'));
  legacy.exec("UPDATE documents SET body=json_set(body,'$.distance',42) WHERE id='stable-ios-id'; PRAGMA user_version=0");
  legacy.exec("DROP INDEX documents_activity_times; DROP INDEX documents_folder");
  legacy.prepare("INSERT INTO documents VALUES (?,?,'activities',?,?)").run('owner','unreadable','{',original.updatedAt);
  legacy.close();
  await start();
  assert.equal((await (await request('routes/'+saved.id)).json()).name,'Renamed ridge');
  assert.deepEqual(await (await request('activities/stable-ios-id')).json(),original);
  assert.ok(!(await (await request('activities?index=1')).json()).some(row=>row.id==='unreadable'));
  assert.deepEqual(await (await request('activities/stable-ios-id','PUT',activity)).json(),original);
  assert.equal((await request('activities/'+saved.id,'PUT',activity)).status,409);
  assert.equal((await request('routes/'+saved.id,'DELETE')).status,200);
  assert.equal((await request('routes/'+saved.id)).status,404);
  assert.equal((await request('activities/stable-ios-id')).status,200);
});
test('a late versioned PUT cannot recreate a deleted route',async()=>{
  const path='routes/deleted-draft',saved=await (await request(path,'PUT',{...route,draft:true})).json();
  assert.ok(saved.updatedAt);assert.equal((await request(path,'DELETE')).status,200);
  for(const draft of [true,false]){const late=await request(path,'PUT',{...route,draft,baseUpdatedAt:saved.updatedAt});
    assert.equal(late.status,409);assert.equal((await late.json()).deleted,true);}
  assert.equal((await request(path)).status,404);
});
test('invalid coordinates, metadata, and activity times cannot enter storage',async()=>{
  for(const doc of [{...route,points:[{lat:91,lng:0},{lat:0,lng:0}]},{...route,checkpoints:[{lat:0,lng:0,name:42}]},{...route,name:''},{...route,points:[route.points[0]]}])assert.equal((await request('routes','POST',doc)).status,400);
  // A blank route (no points yet) saves, so it can be shared and planned together; a hike never may be blank.
  const blank=await request('routes','POST',{name:'Blank',points:[],checkpoints:[],routing:{anchors:[],legs:[]}});
  assert.equal(blank.status,200);assert.deepEqual((await blank.json()).points,[]);
  assert.equal((await request('activities','POST',{name:'Empty hike',points:[],checkpoints:[],startedAt:'2026-01-01T00:00:00Z',endedAt:'2026-01-01T01:00:00Z'})).status,400);
  assert.equal((await request('activities','POST',{...route,startedAt:'bad',endedAt:'bad'})).status,400);
});
test('static assets serve locally and distance handles the date line',async()=>{
  for(const path of ['/','/app.js','/geo.js','/vendor/leaflet.js','/vendor/leaflet.css'])assert.equal((await fetch(base+path)).status,200);
  assert.ok(distance([{lat:0,lng:179.99},{lat:0,lng:-179.99}])<2300);
});
test('snapped geometry and editable anchors persist through the HTTP API',async()=>{
  const a={lat:37,lng:-119},b={lat:37,lng:-118.999},result=await request('snap','POST',{start:a,end:b});assert.equal(result.status,200);const snapped=await result.json();assert.equal(snapped.points.length,4);
  const saved=await (await request('routes','POST',{name:'Snapped test',points:snapped.points,folder:'Trip',notes:'keep notes',routing:{anchors:[a,b],legs:[{mode:'snap',points:snapped.points}]}})).json();const loaded=await (await request('routes/'+saved.id)).json();assert.deepEqual(loaded.routing.legs[0].points,snapped.points);assert.equal(loaded.notes,'keep notes');
  assert.equal((await request('snap','POST',{start:{lat:91,lng:0},end:b})).status,400);
});
test('saved areas and scoped shares exclude the private library and revoke access',async()=>{
  const markup=await (await request('markups','POST',{name:'Shared area',type:'area',folder:'Camping',points:[{lat:37,lng:-119},{lat:37.001,lng:-119},{lat:37.001,lng:-118.999}],notes:'Boundary'})).json();assert.ok(markup.area>0);
  const grant=await (await request('shares','POST',{scope:{folder:'Camping'},permission:'contribute'})).json();
  const headers={Authorization:'Bearer '+grant.token};const shared=await (await request('shared','GET',undefined,headers)).json();assert.equal(shared.documents.length,1);assert.equal(shared.documents[0].id,markup.id);
  assert.equal((await request('routes','GET',undefined,headers)).status,401);
  assert.equal((await request('shared','PUT',{name:'cannot edit'},headers)).status,405);
  const contributed=await (await request('shared','POST',{type:'waypoint',name:'Water',folder:'private',points:[{lat:37,lng:-119}]},headers)).json();assert.equal(contributed.folder,'Camping');
  await request('shares/'+grant.id,'DELETE');assert.equal((await request('shared','GET',undefined,headers)).status,401);
});
test('renaming folders preserves grants and unfiling keeps records while revoking grants',async()=>{
  const item=await (await request('markups','POST',{name:'Folder test',type:'waypoint',folder:'Old trip',points:[{lat:37,lng:-119}]})).json();
  const grant=await (await request('shares','POST',{scope:{folder:'Old trip'}})).json(),headers={Authorization:'Bearer '+grant.token};
  assert.equal((await request('folders','PATCH',{name:'Old trip',newName:'New trip'})).status,200);
  const shared=await (await request('shared','GET',undefined,headers)).json();assert.equal(shared.scope.folder,'New trip');assert.equal(shared.documents[0].id,item.id);
  await request('folders','PATCH',{name:'New trip',newName:''});assert.equal((await request('shared','GET',undefined,headers)).status,401);
  const kept=await (await request('markups/'+item.id)).json();assert.equal(kept.folder,'');assert.equal(kept.name,'Folder test');
});
test('folder rename keeps each record\'s version strictly increasing',async()=>{
  const item=await (await request('markups','POST',{name:'Clock test',type:'waypoint',folder:'Clock trip',points:[{lat:37,lng:-119}]})).json();
  // A version ahead of this clock (another device's clock, or rapid saves) must not be moved backwards.
  const future=new Date(Date.now()+3600000).toISOString(),db=new DatabaseSync(join(dir,'routes.sqlite'));
  db.prepare('UPDATE documents SET body=?,updated=? WHERE id=?').run(JSON.stringify({...item,updatedAt:future}),future,item.id);db.close();
  assert.equal((await request('folders','PATCH',{name:'Clock trip',newName:'Clock trip 2'})).status,200);
  const renamed=await (await request('markups/'+item.id)).json();assert.equal(renamed.folder,'Clock trip 2');assert.ok(Date.parse(renamed.updatedAt)>Date.parse(future),renamed.updatedAt);
});

test('lenient snapping reaches off-network points, and off-trail sections persist',async()=>{
  // 400 m east of the fixture trail: strict snapping refuses, lenient follows the trail as near as it gets.
  const start={lat:37.0005,lng:-119},far={lat:37.0005,lng:-118.9945};
  assert.equal((await request('snap','POST',{start,end:far})).status,400);
  const lenient=await request('snap','POST',{start,end:far,lenient:true});assert.equal(lenient.status,200);
  const geo=await lenient.json();assert.ok(geo.snapped[1].offset>300,'reports how far the tap is from the trail');
  const pts=[start,...geo.points.slice(1),far];
  const saved=await request('routes/offtrail-1','PUT',{name:'Off trail',points:pts,checkpoints:[],routing:{anchors:[start,far],legs:[{mode:'snap',points:pts,offTrail:[[pts.length-2,pts.length-1]]}]}});
  assert.equal(saved.status,200);
  assert.deepEqual((await (await request('routes/offtrail-1')).json()).routing.legs[0].offTrail,[[pts.length-2,pts.length-1]]);
  assert.equal((await request('routes/offtrail-2','PUT',{name:'Bad',points:pts,checkpoints:[],routing:{anchors:[start,far],legs:[{mode:'snap',points:pts,offTrail:[[0,999]]}]}})).status,400);
});
test('a trimmed track keeps its trim when the original recording is uploaded again',async()=>{
  const points=Array.from({length:6},(_,i)=>({lat:37.7+i*0.001,lng:-119.6,time:new Date(Date.parse('2026-11-14T08:00:00Z')+i*60000).toISOString()}));
  const recording={name:'Trim me',points,checkpoints:[],startedAt:points[0].time,endedAt:points[5].time,source:'ios'};
  const first=await (await request('activities/trim-stable-id','PUT',recording)).json();
  const trimmed={...first,points:points.slice(1,4),startedAt:points[1].time,endedAt:points[3].time,trimmedAt:'2026-11-15T12:00:00.000Z',baseUpdatedAt:first.updatedAt};
  const saved=await request('activities/trim-stable-id','PUT',trimmed);assert.equal(saved.status,200);
  const after=await saved.json();assert.equal(after.points.length,3);assert.equal(after.trimmedAt,'2026-11-15T12:00:00.000Z');
  // An iPhone retry or Health re-import of the untrimmed recording succeeds but does not restore the cut points.
  const retry=await request('activities/trim-stable-id','PUT',recording);assert.equal(retry.status,200);
  assert.equal((await retry.json()).points.length,3);
  assert.equal((await (await request('activities/trim-stable-id')).json()).points.length,3);
  // Editing the trimmed track (it carries trimmedAt) still saves.
  const renamed=await request('activities/trim-stable-id','PUT',{...after,name:'Renamed trim',baseUpdatedAt:after.updatedAt});
  assert.equal((await renamed.json()).name,'Renamed trim');
});
test('waypoints keep "hide on map", and the point-elevation endpoint rejects bad input',async()=>{
  const wp={type:'waypoint',name:'Waypoint 11/15/26 21:49',points:[{lat:36.32646,lng:-116.63272}],icon:'flag',folder:'',notes:''};
  const hidden=await (await request('markups/wp-hide','PUT',{...wp,hidden:true})).json();assert.equal(hidden.hidden,true);
  assert.equal((await (await request('markups')).json()).find(m=>m.id==='wp-hide').hidden,true);
  const shown=await (await request('markups/wp-hide','PUT',{...wp,hidden:false,baseUpdatedAt:hidden.updatedAt})).json();assert.equal(shown.hidden,undefined);
  assert.equal((await request('elevation-point?lat=95&lng=0')).status,400);
  assert.equal((await request('elevation-point?lat=abc&lng=0')).status,400);
});
test('terrain rejects malformed modes, empty coordinates and oversized or wrapped boxes',async()=>{
  for(const query of ['','bbox=1,2,3','bbox=,0,0.1,0.1','bbox=0,0,Infinity,0.1','bbox=-118,32,-117,33',
    'bbox=-179.99,0,179.99,0.1','bbox=179.99,0,-179.99,0.1','bbox=0,85,0.1,86',
    'bbox=0,0,0.1,0.1&paths=0','bbox=0,0,0.1,0.1&paths=1&paths=1','bbox=0,0,0.1,0.1&adaptive=97','bbox=0,0,0.1,0.1&adaptive=1&adaptive=1','bbox=0,0,0.1,0.1&bbox=0,0,0.1,0.1'])
    assert.equal((await request('terrain-grid?'+query)).status,400,query);
});

test('legacy and mountain requests for the same box keep separate cached grids',async()=>{
  // Seed one zoom-12 model tile. Both boxes fit inside it and the local probe crosses an 800+ m slope.
  const png=new PNG({width:256,height:256});
  for(let i=0;i<256*256;i++){
    const value=32768+(i%256)*12;
    png.data.set([value>>8,value&255,0,255],4*i);
  }
  const db=new DatabaseSync(join(dir,'map-cache.sqlite'));
  try{db.prepare('INSERT INTO terrain_tiles(key,body,fetched) VALUES(?,?,?)').run('12/2048/2047',PNG.sync.write(png),Date.now());}finally{db.close();}
  const path='terrain-grid?bbox=0.029,0.029,0.059,0.059';
  async function get(suffix){const res=await request(path+suffix);assert.equal(res.status,200);return res.json();}
  const legacy=await get(''),[mountain,duplicate]=await Promise.all([get('&adaptive=1'),get('&adaptive=1')]);
  assert.deepEqual([legacy.cols,legacy.rows,legacy.west],[64,64,0.029]);
  assert.deepEqual([mountain.cols,mountain.rows,mountain.adaptive],[96,96,true]);
  assert.ok(mountain.west<legacy.west&&mountain.north>legacy.north);
  assert.equal(mountain.heights.length,96*96);
  assert.deepEqual(mountain,duplicate);
  assert.deepEqual(await get('&adaptive=1&paths=1'),{...mountain,paths:[]}); // OSM fixture is outside the grid.
  assert.deepEqual(await get('&adaptive=1'),mountain);assert.deepEqual(await get(''),legacy);
});
test('an opted-in Watch grid carries the walking fixture across its real bbox',async()=>{
  const png=new PNG({width:256,height:256});png.data.fill(128);
  const x=Math.floor(61/360*4096),y=Math.floor((1-Math.asinh(Math.tan(37*Math.PI/180))/Math.PI)*2048);
  const db=new DatabaseSync(join(dir,'map-cache.sqlite'));
  try{db.prepare('INSERT OR REPLACE INTO terrain_tiles(key,body,fetched) VALUES(?,?,?)').run(`12/${x}/${y}`,PNG.sync.write(png),Date.now());}finally{db.close();}
  const url='terrain-grid?bbox=-119.001,36.999,-118.998,37.002';
  const res=await request(url+'&paths=1');assert.equal(res.status,200);
  const enriched=await res.json(),legacy=await (await request(url)).json();
  assert.deepEqual(enriched,{...legacy,paths:[{k:1,p:[37,-119,37.001,-119,37.001,-118.999,37,-118.999]}]});
});
test('an edit made from an older copy of a trimmed track is a conflict, not silently dropped',async()=>{
  const points=Array.from({length:6},(_,i)=>({lat:37.7+i*0.001,lng:-119.6,time:new Date(Date.parse('2026-11-14T08:00:00Z')+i*60000).toISOString()}));
  const recording={name:'Stale trim',points,checkpoints:[],startedAt:points[0].time,endedAt:points[5].time,source:'browser'};
  const first=await (await request('activities/stale-trim','PUT',recording)).json();
  await request('activities/stale-trim','PUT',{...first,points:points.slice(1,4),startedAt:points[1].time,endedAt:points[3].time,trimmedAt:'2026-11-15T12:00:00.000Z',baseUpdatedAt:first.updatedAt});
  const stale=await request('activities/stale-trim','PUT',{...recording,name:'Renamed from an old copy',baseUpdatedAt:first.updatedAt});
  assert.equal(stale.status,409);
  // A plain re-upload (no baseUpdatedAt) still keeps the trim.
  assert.equal((await (await request('activities/stale-trim','PUT',recording)).json()).points.length,3);
});

test('first create retries preserve a newer edit and a deletion',async()=>{
  const path='routes/retry-create',body={...route,createId:'operation-1'};
  const first=await (await request(path,'PUT',body)).json();assert.ok(first.updatedAt);
  const again=await (await request(path,'PUT',body)).json();assert.equal(again.createVersion,first.updatedAt);assert.equal(again.updatedAt,first.updatedAt);
  assert.equal((await request(path,'PUT',{...body,createId:'operation-2'})).status,409);
  const edited=await (await request(path,'PUT',{...route,name:'Phone edit',baseUpdatedAt:first.updatedAt})).json();
  const replay=await (await request(path,'PUT',body)).json();assert.equal(replay.name,'Phone edit');assert.equal(replay.updatedAt,edited.updatedAt);
  assert.equal((await request(path,'PUT',{...route,baseUpdatedAt:replay.createVersion})).status,409);
  assert.deepEqual(await (await request(path)).json(),edited);
  await request(path,'DELETE');const deleted=await request(path,'PUT',body);assert.equal(deleted.status,409);assert.equal((await deleted.json()).deleted,true);
  assert.equal((await request(path)).status,404);
  await request(path,'PUT',{...route,name:'A fresh route using the old ID'});
  assert.equal((await request(path,'PUT',body)).status,409);
});

test('reimporting a GPX segment returns the renamed and filed track',async()=>{
  const path='activities/gpx-stable-segment',body={...route,source:'import',startedAt:'2026-11-13T10:00:00Z',endedAt:'2026-11-13T11:00:00Z'};
  const first=await (await request(path,'PUT',body)).json();assert.ok(first.updatedAt);
  const edited=await (await request(path,'PUT',{...first,name:'My hike',folder:'Trips',baseUpdatedAt:first.updatedAt})).json();
  assert.equal(edited.folder,'Trips');assert.deepEqual(await (await request(path,'PUT',body)).json(),edited);
});

test('a recording upload retry preserves a later rename and folder move',async()=>{
  const path='activities/browser-retry',recording={...route,source:'browser',startedAt:'2026-11-13T10:00:00Z',endedAt:'2026-11-13T11:00:00Z'};
  const first=await (await request(path,'PUT',recording)).json();
  const edited=await (await request(path,'PUT',{...first,baseUpdatedAt:first.updatedAt,name:'Ridge walk',folder:'November'})).json();
  assert.equal(edited.folder,'November');assert.equal(edited.name,'Ridge walk');
  assert.deepEqual(await (await request(path,'PUT',recording)).json(),edited);
  assert.deepEqual(await (await request(path)).json(),edited);
});

test('POI endpoint gives local permit context, omits missing demand and invalid input is never reflected',async()=>{
  const path='poi?lat=36.5786&lng=-118.2921&kind=peak&name=Mt.+Whitney';
  assert.equal((await fetch(base+'/api/'+path)).status,401);
  const r=await request(path);assert.equal(r.status,200);
  const info=await r.json();assert.equal(info.summit,true);assert.match(info.permits.summary,/^Day hike: .*day-use permit required/);
  assert.ok(Array.isArray(info.trailheads));assert.equal(info.busy,null);assert.equal(info.popularTimes,null);
  const local=await (await request('poi?lat=37&lng=-119&name=Camp&kind=camp_site')).json();
  assert.equal(local.permits.entrances[0].facility,'41');assert.equal(local.permits.entrances[0].name,'North trail');
  assert.equal(local.permits.summary,'');assert.deepEqual(local.trailheads,[]);
  const bad=await request('poi?lat=1&lng=0&name=%3Cscript%3E');assert.equal(bad.status,400);assert.doesNotMatch(await bad.text(),/script/);
});
