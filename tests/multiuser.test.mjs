import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';

// Real server, Tailscale mode on a Unix socket, invited people, starting from a pre-existing single-user library.
const dir=mkdtempSync(join(tmpdir(),'rc-multi-')),socket=join(dir,'http.sock');let child;
const route=(name,folder='')=>({name,folder,points:[{lat:37.74,lng:-119.57},{lat:37.75,lng:-119.58}],checkpoints:[]});
before(async()=>{
  const legacy=new DatabaseSync(join(dir,'routes.sqlite'));
  legacy.exec('CREATE TABLE documents (id TEXT PRIMARY KEY, kind TEXT NOT NULL, body TEXT NOT NULL, updated TEXT NOT NULL)');
  legacy.prepare('INSERT INTO documents VALUES (?,?,?,?)').run('old-route','routes',JSON.stringify({...route('Owner history','Trip'),id:'old-route',updatedAt:'2026-01-01T00:00:00.000Z'}),'2026-01-01T00:00:00.000Z');
  legacy.close();
  child=spawn(process.execPath,['server.mjs'],{cwd:join(import.meta.dirname,'..'),env:{...process.env,AUTH_MODE:'tailscale',SOCKET_PATH:socket,DATA_DIR:dir,OWNER_LOGIN:'owner@example.com',TAILSCALE_ALLOWED_LOGINS:'owner@example.com,Friend@Example.com,sam@example.com,quiet@example.com,solo@example.com',OSM_FIXTURE:join(import.meta.dirname,'fixtures/network.json')},stdio:['ignore','pipe','pipe']});
  let ready='';await new Promise((resolve,reject)=>{child.stdout.on('data',d=>{ready+=d;if(ready.includes('Unix socket'))resolve();});child.on('exit',c=>reject(Error('Server exited '+c)));});
});
after(async()=>{child.kill();await once(child,'exit');rmSync(dir,{recursive:true,force:true});});
function call(path,login,{method='GET',body,headers={}}={}){return new Promise((resolve,reject)=>{const req=http.request({socketPath:socket,path,method,headers:{...(login?{'Tailscale-User-Login':login}:{}),...(body?{'Content-Type':'application/json'}:{}),...headers}},res=>{let t='';res.on('data',d=>t+=d);res.on('end',()=>resolve({status:res.statusCode,body:t?JSON.parse(t):null,etag:res.headers.etag}));});req.on('error',reject);if(body)req.write(JSON.stringify(body));req.end();});}
const OWNER='owner@example.com',FRIEND='friend@example.com';
const THIRD='sam@example.com',QUIET='quiet@example.com',SOLO='solo@example.com';

test('the existing library migrates to the owner, with a backup, and nobody else sees it',async()=>{
  assert.ok(readdirSync(dir).some(f=>f.startsWith('routes.pre-multiuser-')),'a pre-migration backup is kept');
  assert.deepEqual((await call('/api/routes',OWNER)).body.map(r=>r.name),['Owner history']);
  assert.deepEqual((await call('/api/routes',FRIEND)).body,[]);
  assert.equal((await call('/api/routes/old-route',FRIEND)).status,404);
});

test('each person has a private library: reads, writes, ids and deletes never cross',async()=>{
  assert.equal((await call('/api/routes/same-id','FRIEND@example.com',{method:'PUT',body:route('Friend loop')})).status,200,'login case does not matter');
  assert.equal((await call('/api/routes/same-id',OWNER,{method:'PUT',body:route('Owner ridge')})).status,200,'the same id in another library is a different item');
  assert.equal((await call('/api/routes/same-id',OWNER)).body.name,'Owner ridge');
  assert.equal((await call('/api/routes/same-id',FRIEND)).body.name,'Friend loop');
  // A stale/foreign base version cannot be used to reach the other library.
  assert.equal((await call('/api/routes/old-route',FRIEND,{method:'PUT',body:{...route('Hijack'),baseUpdatedAt:'2026-01-01T00:00:00.000Z'}})).status,409,'a version of an item this library never had is refused');
  assert.equal((await call('/api/routes/old-route',OWNER)).body.name,'Owner history','the owner’s route is untouched');
  assert.equal((await call('/api/routes/same-id',FRIEND,{method:'DELETE'})).status,200);
  assert.equal((await call('/api/routes/same-id',OWNER)).body.name,'Owner ridge','deleting mine does not delete yours');
  const hike={...route('Friend hike'),startedAt:'2026-11-13T10:00:00Z',endedAt:'2026-11-13T11:00:00Z',source:'ios'};
  assert.equal((await call('/api/activities/hike-1',FRIEND,{method:'PUT',body:hike})).status,200);
  assert.deepEqual((await call('/api/activities',OWNER)).body,[]);
  // The sync index lists ids and versions only, from your own library.
  const index=(await call('/api/activities?index=1',FRIEND)).body,saved=(await call('/api/activities/hike-1',FRIEND)).body;
  assert.deepEqual(index,[{id:'hike-1',updatedAt:saved.updatedAt,name:'Friend hike',points:saved.points.length}]);
  assert.deepEqual((await call('/api/activities?index=1',OWNER)).body,[]);
  // A track swapped on the server (Use Watch track) is flagged in the index, so the phone refreshes its copy and drops the merged Watch copy.
  assert.equal((await call('/api/activities/hike-1',FRIEND,{method:'PUT',body:{...hike,trimmedAt:'2026-11-14T00:00:00.000Z',watchTrack:'health-ABC',baseUpdatedAt:saved.updatedAt}})).status,200);
  const [entry]=(await call('/api/activities?index=1',FRIEND)).body;
  assert.equal(entry.trimmedAt,'2026-11-14T00:00:00.000Z');assert.equal(entry.watchTrack,'health-ABC');
});

test('folder renames, cached responses and shares stay inside one library',async()=>{
  await call('/api/routes/f1',FRIEND,{method:'PUT',body:route('Friend trip','Trip')});
  assert.equal((await call('/api/folders',FRIEND,{method:'PATCH',body:{name:'Trip',newName:'Renamed'}})).body.updated,1);
  assert.equal((await call('/api/routes/old-route',OWNER)).body.folder,'Trip','renaming my folder leaves yours alone');
  // The library cache validator is per person: one person's ETag never validates another's list.
  const mine=await call('/api/routes',OWNER),theirs=await call('/api/routes',FRIEND,{headers:{'If-None-Match':mine.etag}});
  assert.notEqual(mine.etag,theirs.etag);assert.equal(theirs.status,200);
  const grant=(await call('/api/shares',OWNER,{method:'POST',body:{scope:{folder:'Trip'}}})).body;
  assert.deepEqual((await call('/api/shares',FRIEND)).body,[]);
  await call('/api/shares/'+grant.id,FRIEND,{method:'DELETE'});
  const shared=await call('/api/shared',null,{headers:{Authorization:'Bearer '+grant.token}});
  assert.equal(shared.status,200,'another person cannot revoke my link');assert.deepEqual(shared.body.documents.map(d=>d.name),['Owner history']);
});

test('permit search, detail and demand require a Tailscale login', async () => {
  for (const path of ['entrances?lat=37&lng=-119','entrances/72','demand?facility=41&from=2025-07-01&to=2025-07-01'])
    assert.equal((await call('/api/permits/'+path,null)).status,401,path);
});

test('people who are not invited still get nothing',async()=>{
  const r=await call('/api/routes','stranger@example.com');assert.equal(r.status,401);assert.match(r.body.error,/not invited/);
  assert.equal((await call('/api/routes',null)).status,401);
});

test('sharing between people: read-only, revocable, follows renames and deletes, never to strangers',async()=>{
  const members=(await call('/api/members',OWNER)).body;assert.deepEqual(members.map(m=>m.login),[FRIEND,THIRD,QUIET,SOLO]);
  await call('/api/routes/plan-1',OWNER,{method:'PUT',body:route('Night loop','Night hiking')});
  await call('/api/routes/plan-2',OWNER,{method:'PUT',body:route('Ridge','Night hiking')});
  await call('/api/routes/private-1',OWNER,{method:'PUT',body:route('Private','Solo')});
  // Only invited people, only my own items.
  assert.equal((await call('/api/grants',OWNER,{method:'POST',body:{grantee:'stranger@example.com',scope:{folder:'Night hiking'}}})).status,400);
  assert.equal((await call('/api/grants',OWNER,{method:'POST',body:{grantee:OWNER,scope:{folder:'Night hiking'}}})).status,400);
  assert.equal((await call('/api/grants',FRIEND,{method:'POST',body:{grantee:OWNER,scope:{kind:'routes',id:'plan-1'}}})).status,400,'cannot share someone else’s route');
  const folder=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:FRIEND,scope:{folder:'Night hiking'}}})).body;
  const again=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:FRIEND,scope:{folder:'Night hiking'}}})).body;assert.equal(again.id,folder.id,'sharing twice is one grant');
  let shared=(await call('/api/shared-with-me',FRIEND)).body;
  assert.deepEqual(shared.map(d=>d.name).sort(),['Night loop','Ridge']);assert.ok(shared.every(d=>d.sharedBy===OWNER&&d.kind==='routes'));
  assert.deepEqual((await call('/api/shared-with-me',OWNER)).body,[],'nothing is shared with the owner');
  // Read-only: the friend's PUT to that id only ever touches the friend's own library.
  await call('/api/routes/plan-1',FRIEND,{method:'PUT',body:route('Tampered')});
  assert.equal((await call('/api/routes/plan-1',OWNER)).body.name,'Night loop');
  // Only the owner sees and revokes their grants.
  assert.deepEqual((await call('/api/grants',FRIEND)).body,[]);
  await call('/api/grants/'+folder.id,FRIEND,{method:'DELETE'});assert.equal((await call('/api/shared-with-me',FRIEND)).body.length,2);
  // Renaming the folder keeps the share; deleting an item removes it from the share.
  await call('/api/folders',OWNER,{method:'PATCH',body:{name:'Night hiking',newName:'Night hikes'}});
  assert.equal((await call('/api/shared-with-me',FRIEND)).body.length,2);
  const item=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:FRIEND,scope:{kind:'routes',id:'private-1'}}})).body;
  assert.ok((await call('/api/shared-with-me',FRIEND)).body.some(d=>d.name==='Private'));
  await call('/api/routes/private-1',OWNER,{method:'DELETE'});
  assert.ok(!(await call('/api/shared-with-me',FRIEND)).body.some(d=>d.name==='Private'));
  assert.ok(!(await call('/api/grants',OWNER)).body.some(g=>g.id===item.id),'deleting the item removes its grant');
  await call('/api/grants/'+folder.id,OWNER,{method:'DELETE'});
  assert.deepEqual((await call('/api/shared-with-me',FRIEND)).body,[]);
  assert.equal((await call('/api/shared-with-me','stranger@example.com')).status,401);
});

test('review fixes: no folder merges, recipients can decline, kind filter',async()=>{
  await call('/api/routes/m1',OWNER,{method:'PUT',body:route('Shared one','Open')});
  await call('/api/routes/m2',OWNER,{method:'PUT',body:route('Secret','Closed')});
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:FRIEND,scope:{folder:'Open'}}})).body;
  const merge=await call('/api/folders',OWNER,{method:'PATCH',body:{name:'Open',newName:'Closed'}});
  assert.equal(merge.status,400);assert.match(merge.body.error,/already exists/);
  assert.ok(!(await call('/api/shared-with-me',FRIEND)).body.some(d=>d.name==='Secret'),'a rename can never widen a share');
  await call('/api/markups/w1',OWNER,{method:'PUT',body:{name:'Spring',type:'waypoint',folder:'Open',points:[{lat:37.7,lng:-119.6}]}});
  assert.deepEqual((await call('/api/shared-with-me?kind=routes',FRIEND)).body.map(d=>d.kind),['routes']);
  assert.equal((await call('/api/shared-with-me/'+g.id,OWNER,{method:'DELETE'})).status,200);
  assert.ok((await call('/api/shared-with-me',FRIEND)).body.length>0,'only the recipient can decline');
  await call('/api/shared-with-me/'+g.id,FRIEND,{method:'DELETE'});
  assert.deepEqual((await call('/api/shared-with-me',FRIEND)).body,[]);
});

test('snapping follows trails you have walked, and only tracks you may see',async()=>{
  // An unmapped trail heading east from the fixture trail's corner, walked by the friend.
  const walked=Array.from({length:30},(_,i)=>({lat:37.0005+Math.sin(i/6)*0.00005,lng:-118.999+i*0.0001,time:new Date(Date.UTC(2026,10,1,8,0,i*20)).toISOString()}));
  const hike={name:'Unmapped east trail',points:walked,checkpoints:[],startedAt:walked[0].time,endedAt:walked.at(-1).time,source:'ios'};
  assert.equal((await call('/api/activities/east-1',FRIEND,{method:'PUT',body:hike})).status,200);
  const ask=login=>call('/api/snap',login,{method:'POST',body:{start:{lat:37,lng:-119},end:{lat:37.0005,lng:-118.9965},lenient:true}});
  const mine=(await ask(FRIEND)).body;
  assert.equal(mine.usedTracks,true);assert.ok(mine.snapped[1].offset<15,'the tap is on the walked trail');
  assert.ok(mine.points.filter(p=>p.lng>-118.9985).length>5,'follows the walked trail, not a straight line');
  const theirs=(await ask(OWNER)).body;
  assert.equal(theirs.usedTracks,false,'another person’s track is private');assert.ok(theirs.snapped[1].offset>200);
  // Once shared, the owner can follow it too.
  await call('/api/grants',FRIEND,{method:'POST',body:{grantee:OWNER,scope:{kind:'activities',id:'east-1'}}});
  assert.equal((await ask(OWNER)).body.usedTracks,true);
  // Strict snapping (no `lenient`) never uses tracks.
  assert.equal((await call('/api/snap',FRIEND,{method:'POST',body:{start:{lat:37,lng:-119},end:{lat:37.0005,lng:-118.999}}})).body.usedTracks===true,false);
});

const groupHike=(extra={})=>({source:'ios',elevationSource:'barometer',name:'Secret summit name',notes:'Secret notes',folder:'Secret folder',
  startedAt:'2026-01-03T10:00:00Z',endedAt:'2026-01-03T11:00:00Z',
  points:[{lat:37,lng:-119,altitude:100},{lat:37,lng:-118.999,altitude:102},{lat:37,lng:-118.998,altitude:110}],...extra});
const consent=(login,on)=>call('/api/member-settings',login,{method:'PUT',body:{groupHikes:on}});
const companions=(login,id)=>call(`/api/activities/${id}/companions`,login);

test('group hikes: consent defaults off and only the signed-in login can change it',async()=>{
  assert.deepEqual((await call('/api/member-settings',OWNER)).body,{groupHikes:false});
  assert.deepEqual((await call('/api/member-settings',FRIEND)).body,{groupHikes:false});
  assert.equal((await call('/api/member-settings',null)).status,401);
  assert.equal((await consent('stranger@example.com',true)).status,401);
  assert.equal((await consent(OWNER,true)).status,200);
  assert.deepEqual((await call('/api/member-settings',FRIEND)).body,{groupHikes:false});
  assert.equal((await call('/api/member-settings',OWNER,{method:'PUT',body:{login:FRIEND,groupHikes:true}})).status,400);
  assert.equal((await call('/api/member-settings',OWNER,{method:'PUT',body:{groupHikes:'true'}})).status,400);
  assert.equal((await call('/api/member-settings',OWNER,{method:'PUT',body:{groupHikes:false},headers:{Origin:'https://other.example'}})).status,403);
});

test('group hikes: mutual companions expose only identity and correct stats, without granting read access',async()=>{
  await consent(OWNER,true);await consent(FRIEND,true);
  const own=(await call('/api/activities/group-own',OWNER,{method:'PUT',body:groupHike()})).body;
  const other=(await call('/api/activities/group-friend-secret-id',FRIEND,{method:'PUT',body:groupHike({name:'Private friend hike name',startedAt:'2026-01-03T10:10:00Z',endedAt:'2026-01-03T10:40:00Z',pauses:[{from:'2026-01-03T10:20:00Z',to:'2026-01-03T10:25:00Z'}]})})).body;
  const result=await companions(OWNER,own.id),back=await companions(FRIEND,other.id);
  assert.equal(result.status,200);assert.equal(back.status,200);
  const expected=(doc,elapsedSeconds,movingSeconds)=>({distance:doc.distance,elapsedSeconds,movingSeconds,climb:10,startedAt:doc.startedAt,endedAt:doc.endedAt});
  const member=(await call('/api/members',OWNER)).body.find(m=>m.login===FRIEND);
  assert.deepEqual(result.body,{companions:[{login:FRIEND,name:member.name||member.login,stats:expected(other,1800,1500)}]});
  assert.deepEqual(back.body,{companions:[{login:OWNER,name:'Owner',stats:expected(own,3600,3600)}]});
  const raw=JSON.stringify(result.body);
  for(const secret of [other.id,other.name,other.notes,other.folder,'points','activityId','routeId'])assert.ok(!raw.includes(secret),secret+' is private');
  assert.equal((await call('/api/activities/'+other.id,OWNER)).status,404,'consent is not a read grant');
  assert.equal((await companions(OWNER,other.id)).status,404);
  await call('/api/grants',FRIEND,{method:'POST',body:{grantee:OWNER,scope:{kind:'activities',id:other.id}}});
  assert.equal((await companions(OWNER,other.id)).status,404,'even a read grant cannot access another owner’s companions');
  assert.equal((await companions(null,own.id)).status,401);
  const share=(await call('/api/shares',OWNER,{method:'POST',body:{scope:{kind:'activities',id:own.id}}})).body;
  assert.equal((await call(`/api/activities/${own.id}/companions`,null,{headers:{Authorization:'Bearer '+share.token}})).status,401);
});

test('group hikes: either opt-out immediately hides cached companions, as do time and location edits',async()=>{
  await consent(FRIEND,false);
  assert.deepEqual((await companions(OWNER,'group-own')).body,{companions:[]});
  assert.deepEqual((await companions(FRIEND,'group-friend-secret-id')).body,{consent:false,companions:[]});
  await consent(FRIEND,true);assert.equal((await companions(OWNER,'group-own')).body.companions.length,1);
  await consent(OWNER,false);
  assert.deepEqual((await companions(FRIEND,'group-friend-secret-id')).body,{companions:[]});
  assert.deepEqual((await companions(OWNER,'group-own')).body,{consent:false,companions:[]});
  assert.equal((await companions(OWNER,'group-friend-secret-id')).status,404,'owner check precedes consent');
  await consent(OWNER,true);
  const path='/api/activities/group-friend-secret-id';
  const edit=async changes=>{const {updatedAt}=(await call(path,FRIEND)).body;
    assert.equal((await call(path,FRIEND,{method:'PUT',body:groupHike({...changes,baseUpdatedAt:updatedAt})})).status,200);};
  await edit({startedAt:'2026-01-03T12:00:00Z',endedAt:'2026-01-03T13:00:00Z'});
  assert.deepEqual((await companions(OWNER,'group-own')).body,{companions:[]});
  await edit({points:groupHike().points.map(p=>({...p,lat:38}))});
  assert.deepEqual((await companions(OWNER,'group-own')).body,{companions:[]});
  await edit({});
  assert.equal((await companions(OWNER,'group-own')).body.companions.length,1);
});

test('group hikes: retained activities of a removed member never appear, even with saved consent',async()=>{
  const store=new DatabaseSync(join(dir,'routes.sqlite'));
  try{
    store.prepare("INSERT INTO documents VALUES (?,?,'activities',?,?)").run('removed@example.com','removed-hike',JSON.stringify({...groupHike(),id:'removed-hike',distance:200}),'2026-01-03T12:00:00Z');
    store.prepare('INSERT INTO member_settings VALUES (?,1)').run('removed@example.com');
  }finally{store.close();}
  const result=(await companions(OWNER,'group-own')).body;
  assert.deepEqual(result.companions.map(c=>c.login),[FRIEND]);
  assert.equal((await companions('removed@example.com','removed-hike')).status,401);
});

const phase2Hike=(extra={})=>groupHike({startedAt:'2026-03-03T10:00:00Z',endedAt:'2026-03-03T11:00:00Z',folder:'Group share test',...extra});
const shareGroup=(login,id,body={})=>call(`/api/activities/${id}/share-with-group`,login,{method:'POST',body});

test('group sharing: only consenting matched members, ignores forged recipients, idempotent and revocable',async()=>{
  for(const login of [OWNER,FRIEND,THIRD,SOLO])await consent(login,true);
  await consent(QUIET,false);
  for(const [login,id] of [[OWNER,'phase2-own'],[FRIEND,'phase2-friend'],[THIRD,'phase2-third'],[QUIET,'phase2-quiet']]){
    assert.equal((await call('/api/activities/'+id,login,{method:'PUT',body:phase2Hike()})).status,200);
  }
  await call('/api/activities/phase2-solo',SOLO,{method:'PUT',body:phase2Hike({points:groupHike().points.map(p=>({...p,lat:38}))})});
  const existing=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:FRIEND,scope:{kind:'activities',id:'phase2-own'}}})).body;
  const forged={logins:[QUIET,SOLO,'stranger@example.com'],grantee:QUIET,scope:{folder:'Group share test'},expected:[FRIEND,THIRD]};
  const result=await shareGroup(OWNER,'phase2-own',forged);
  assert.equal(result.status,200);assert.deepEqual(result.body,{shared:[FRIEND,THIRD]});
  const given=async()=>(await call('/api/grants',OWNER)).body.filter(g=>g.scope.id==='phase2-own');
  const first=await given();assert.equal(first.length,2);assert.ok(first.some(g=>g.id===existing.id));
  assert.ok(first.every(g=>g.scope.kind==='activities'&&[FRIEND,THIRD].includes(g.grantee)));
  assert.deepEqual((await shareGroup(OWNER,'phase2-own',forged)).body,result.body);assert.deepEqual(await given(),first);
  for(const login of [QUIET,SOLO])assert.ok(!(await call('/api/shared-with-me',login)).body.some(d=>d.id==='phase2-own'));
  assert.equal((await shareGroup(FRIEND,'phase2-own',{expected:[]})).status,404,'even recipients cannot reshare a foreign activity');
  assert.equal((await shareGroup(null,'phase2-own')).status,401);
  assert.equal((await call('/api/activities/phase2-own/share-with-group',OWNER,{method:'POST',body:{},headers:{Origin:'https://other.example'}})).status,403);
  const third=first.find(g=>g.grantee===THIRD);
  await call('/api/grants/'+third.id,OWNER,{method:'DELETE'});
  assert.ok(!(await call('/api/shared-with-me',THIRD)).body.some(d=>d.id==='phase2-own'),'normal revoke still works');
  await consent(THIRD,false);
  assert.equal((await shareGroup(OWNER,'phase2-own',forged)).status,409,'THIRD left the group after the page named them: nothing is shared');
  assert.deepEqual((await shareGroup(OWNER,'phase2-own',{...forged,expected:[FRIEND]})).body,{shared:[FRIEND]},'consent is checked again after a cached match');
  await call('/api/shared-with-me/'+existing.id,FRIEND,{method:'DELETE'});
  assert.ok(!(await call('/api/shared-with-me',FRIEND)).body.some(d=>d.id==='phase2-own'),'normal decline still works');
  await consent(OWNER,false);
  assert.equal((await shareGroup(OWNER,'phase2-own')).status,403);assert.deepEqual(await given(),[]);
  assert.equal((await shareGroup(OWNER,'phase2-friend')).status,404,'ownership is checked before consent');
  await consent(OWNER,true);
});

test('companion shared ids follow exact item or folder access, revoke and decline without leaking hike data',async()=>{
  const read=async()=>(await companions(OWNER,'phase2-own')).body;
  const privateResult=await read();assert.deepEqual(privateResult.companions.map(c=>c.login),[FRIEND]);
  assert.deepEqual(Object.keys(privateResult.companions[0]).sort(),['login','name','stats']);
  await call('/api/activities/phase2-unmatched',FRIEND,{method:'PUT',body:phase2Hike({startedAt:'2026-04-03T10:00:00Z',endedAt:'2026-04-03T11:00:00Z',folder:'Elsewhere'})});
  await call('/api/grants',FRIEND,{method:'POST',body:{grantee:OWNER,scope:{kind:'activities',id:'phase2-unmatched'}}});
  await call('/api/shares',FRIEND,{method:'POST',body:{scope:{kind:'activities',id:'phase2-friend'}}});
  assert.deepEqual(await read(),privateResult,'another hike and a public link do not authorize this matching id');
  const direct=(await call('/api/grants',FRIEND,{method:'POST',body:{grantee:OWNER,scope:{kind:'activities',id:'phase2-friend'}}})).body;
  const expected={companions:[{...privateResult.companions[0],shared:{id:'phase2-friend'}}]};
  assert.deepEqual(await read(),expected,'the only additional field is shared.id');
  const opened=(await call('/api/shared-with-me?kind=activities',OWNER)).body.find(d=>d.id==='phase2-friend'&&d.sharedBy===FRIEND);
  assert.ok(opened,'the existing Shared flow can open the track');
  for(const secret of [opened.name,opened.notes,opened.folder,'points','checkpoints','pauses','updatedAt'])assert.ok(!JSON.stringify(await read()).includes(secret),secret+' stays out of companions');
  await call('/api/grants/'+direct.id,FRIEND,{method:'DELETE'});assert.deepEqual(await read(),privateResult);
  const folder=(await call('/api/grants',FRIEND,{method:'POST',body:{grantee:OWNER,scope:{folder:'Group share test'}}})).body;
  assert.deepEqual(await read(),expected,'folder sharing counts too');
  await call('/api/shared-with-me/'+folder.id,OWNER,{method:'DELETE'});assert.deepEqual(await read(),privateResult);
});

test('folder rename refuses empty destinations with a live link or a personal grant',async()=>{
  const source='Private rename source',path='/api/routes/rename-private';
  await call(path,OWNER,{method:'PUT',body:route('Private',source)});
  for(const [api,folder] of [['shares','Link destination'],['grants','Grant destination']]){
    const seed='/api/routes/rename-seed';
    await call(seed,OWNER,{method:'PUT',body:route('Seed',folder)});
    assert.equal((await call('/api/'+api,OWNER,{method:'POST',body:{scope:{folder},grantee:FRIEND}})).status,200);
    await call(seed,OWNER,{method:'DELETE'});
    const rename=await call('/api/folders',OWNER,{method:'PATCH',body:{name:source,newName:folder}});
    assert.equal(rename.status,400);assert.match(rename.body.error,/already exists/);
    assert.equal((await call(path,OWNER)).body.folder,source);
  }
});

test('a recording bound to one login cannot upload into another library',async()=>{
  const path='/api/activities/bound-recording',body=groupHike({source:'browser',recordedBy:OWNER});
  const denied=await call(path,FRIEND,{method:'PUT',body});
  assert.equal(denied.status,403);assert.ok(denied.body.error.includes(OWNER));
  assert.equal((await call(path,FRIEND)).status,404);
  assert.equal((await call(path,OWNER,{method:'PUT',body})).status,200);
});
