import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once,EventEmitter} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {LiveGroups} from '../lib/live-group.mjs';
// Every event and answer is stamped with the server start; most tests compare the rest.
const unstamp=d=>{if(!d||typeof d!=='object'||Array.isArray(d))return {data:d,boot:null};const {bootId,epoch,...data}=d;return {data,boot:{bootId,epoch}};};
const bare=({serverTime:_t,epoch:_e,bootId:_b,...r})=>r;

// Live group hikes: a real server in Tailscale mode on a Unix socket, with invited people.
const dir=mkdtempSync(join(tmpdir(),'rc-live-group-')),socket=join(dir,'http.sock');let child;
const LEAD='lead@example.com',A='a@example.com',B='b@example.com',C='c@example.com',OUTSIDER='outsider@example.com';
const CROWD=Array.from({length:30},(_,i)=>`m${i}@example.com`);
async function start(logins){
  child=spawn(process.execPath,['server.mjs'],{cwd:join(import.meta.dirname,'..'),env:{...process.env,AUTH_MODE:'tailscale',SOCKET_PATH:socket,DATA_DIR:dir,OWNER_LOGIN:logins[0],TAILSCALE_ALLOWED_LOGINS:logins.join(','),PROXY_PORT:''},stdio:['ignore','pipe','pipe']});
  let ready='';await new Promise((resolve,reject)=>{child.stdout.on('data',d=>{ready+=d;if(ready.includes('Unix socket'))resolve();});child.on('exit',c=>reject(Error('Server exited '+c)));});
}
async function stop(){if(child&&child.exitCode===null){child.kill();await once(child,'exit');}}
before(()=>start([LEAD,A,B,C,...CROWD]));
after(async()=>{await stop();rmSync(dir,{recursive:true,force:true});});
function call(path,login,{method,body}={}){method??=body?'POST':'GET';return new Promise((resolve,reject)=>{const req=http.request({socketPath:socket,path,method,headers:{...(login?{'Tailscale-User-Login':login}:{}),...(body?{'Content-Type':'application/json'}:{})}},res=>{let t='';res.on('data',d=>t+=d);res.on('end',()=>resolve({status:res.statusCode,body:t?JSON.parse(t):null}));});req.on('error',reject);if(body)req.write(JSON.stringify(body));req.end();});}
// A live stream, read as events. `next(type)` waits for the next unread event of that type (or fails after 3 s).
function stream(path,login){
  const events=[],waiters=[];let res,buf='',ended=false;
  const push=e=>{events.push(e);for(const w of [...waiters])if(w.type===e.event){waiters.splice(waiters.indexOf(w),1);clearTimeout(w.t);e.used=true;w.resolve(e.data);break;}};
  const ready=new Promise((resolve,reject)=>{const req=http.request({socketPath:socket,path,headers:login?{'Tailscale-User-Login':login}:{}},r=>{res=r;resolve(r.statusCode);
    r.on('data',d=>{buf+=d;let i;while((i=buf.indexOf('\n\n'))>=0){const chunk=buf.slice(0,i);buf=buf.slice(i+2);const ev=/^event: (.*)$/m.exec(chunk)?.[1],data=/^data: (.*)$/m.exec(chunk)?.[1];if(ev)push({event:ev,...unstamp(JSON.parse(data))});}});
    r.on('end',()=>{ended=true;push({event:'end',data:null});});});req.on('error',reject);req.end();});
  return {ready,events,get ended(){return ended;},
    next:type=>{const seen=events.find(e=>e.event===type&&!e.used);if(seen){seen.used=true;return Promise.resolve(seen.data);}
      return new Promise((resolve,reject)=>{const w={type,resolve};w.t=setTimeout(()=>{waiters.splice(waiters.indexOf(w),1);reject(Error(`no ${type} event`));},3000);waiters.push(w);});},
    close:()=>res?.destroy()};
}
const G='/api/live-groups';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function group(lead,members=[],control){
  const g=(await call(G,lead,{body:{name:'Ridge walk',...(control?{control}:{})}})).body;
  for(const m of members){assert.equal((await call(`${G}/${g.id}/invites`,lead,{body:{login:m}})).status,200);assert.equal((await call(`${G}/${g.id}/accept`,m,{method:'POST'})).status,200);}
  return g;
}
const end=async(id,lead)=>assert.equal((await call(`${G}/${id}/end`,lead,{method:'POST'})).status,200);

test('create, invite, accept, decline; invitations only for server members; one group at a time',async()=>{
  const created=await call(G,LEAD,{body:{name:'Ridge walk'}});
  assert.equal(created.status,200);const id=created.body.id;
  assert.equal(created.body.lead,LEAD);assert.equal(created.body.control,'lead');assert.equal(created.body.hike.state,'idle');assert.equal(created.body.hike.seq,0);
  assert.deepEqual(created.body.members.map(m=>m.login),[LEAD]);assert.equal(created.body.members[0].sharesVitals,false,'vitals are off by default');
  assert.equal((await call(G,LEAD,{body:{}})).status,409,'already in a group');
  assert.equal((await call(`${G}/${id}/invites`,LEAD,{body:{login:OUTSIDER}})).status,400,'not a server member');
  assert.equal((await call(`${G}/${id}/invites`,A,{body:{login:B}})).status,404,'not in the group');
  const inv=await call(`${G}/${id}/invites`,LEAD,{body:{login:A.toUpperCase()}});
  assert.equal(inv.status,200);assert.deepEqual(inv.body.invites.map(i=>i.login),[A]);
  await call(`${G}/${id}/invites`,LEAD,{body:{login:B}});await call(`${G}/${id}/invites`,LEAD,{body:{login:C}});
  const mineA=(await call(`${G}/mine`,A)).body;assert.equal(mineA.group,null);assert.equal(mineA.invites[0].id,id);assert.equal(mineA.invites[0].lead,LEAD);
  assert.equal(mineA.invites[0].members,1);assert.equal(mineA.invites[0].position,undefined);
  assert.equal((await call(`${G}/${id}`,A)).status,404,'an invitee does not see positions before joining');
  const accepted=await call(`${G}/${id}/accept`,A,{method:'POST'});
  assert.equal(accepted.status,200);assert.deepEqual(accepted.body.members.map(m=>m.login),[LEAD,A]);
  assert.equal((await call(`${G}/${id}/accept`,A,{method:'POST'})).status,200,'accepting twice is harmless');
  assert.equal((await call(`${G}/mine`,A)).body.group.id,id);
  assert.equal((await call(`${G}/${id}/decline`,B,{method:'POST'})).status,200);
  assert.equal((await call(`${G}/${id}/accept`,B,{method:'POST'})).status,404,'a declined invitation is gone');
  assert.equal((await call(`${G}/${id}/invites/${encodeURIComponent(C)}`,LEAD,{method:'DELETE'})).body.invites.length,0);
  assert.equal((await call(`${G}/${id}/accept`,C,{method:'POST'})).status,404,'an uninvited person cannot accept');
  assert.equal((await call(`${G}/${id}/invites/${encodeURIComponent(B)}`,A,{method:'DELETE'})).status,403,'only the lead uninvites');
  await end(id,LEAD);
  assert.equal((await call(`${G}/mine`,A)).body.group,null);
  const after=(await call(`${G}/${id}`,A)).body;assert.equal(after.hike.state,'ended','still described during the grace period');
  assert.equal((await call(`${G}/${id}/leave`,A,{method:'POST'})).status,410);
});

test('QR join: valid, already a member, revoked, refused for a non-member and after the group ends',async()=>{
  const g=await group(LEAD);
  assert.equal((await call(`${G}/${g.id}/join-tokens`,A,{method:'POST'})).status,404,'not in the group');
  const t=(await call(`${G}/${g.id}/join-tokens`,LEAD,{method:'POST'})).body;
  assert.match(t.token,/^[0-9a-f]{64}$/);assert.equal(t.url,'/#group-join='+t.token,'the token travels in the fragment');assert.ok(t.expires-Date.now()<=15*60000&&t.expires-Date.now()>14*60000);
  assert.equal((await call(`${G}/join`,OUTSIDER,{body:{token:t.token}})).status,401,'someone not on the server never gets in');
  assert.equal((await call(`${G}/join`,A,{body:{token:'0'.repeat(64)}})).status,404);
  assert.equal((await call(`${G}/join`,A,{body:{token:'nope'}})).status,404);
  const joined=await call(`${G}/join`,A,{body:{token:t.token}});assert.equal(joined.status,200);assert.deepEqual(joined.body.members.map(m=>m.login),[LEAD,A]);
  const again=await call(`${G}/join`,A,{body:{token:t.token}});assert.equal(again.status,200,'already a member: the same group, once');assert.equal(again.body.members.length,2);
  assert.equal((await call(`${G}/join`,LEAD,{body:{token:t.token}})).status,200,'the lead joining is a no-op');
  assert.equal((await call(`${G}/${g.id}/join-tokens/${t.id}`,A,{method:'DELETE'})).status,403,'only the lead revokes');
  assert.equal((await call(`${G}/${g.id}/join-tokens/${t.id}`,LEAD,{method:'DELETE'})).status,200);
  assert.equal((await call(`${G}/join`,B,{body:{token:t.token}})).status,404,'revoked');
  const t2=(await call(`${G}/${g.id}/join-tokens`,LEAD,{method:'POST'})).body;
  await end(g.id,LEAD);
  assert.equal((await call(`${G}/join`,B,{body:{token:t2.token}})).status,404,'ended group');
});

test('QR join: an expired code is refused (clock)',()=>{
  let now=1_000_000;const db=new DatabaseSync(':memory:'),members=new Set([LEAD,A]);
  const lg=new LiveGroups(db,{isMember:l=>members.has(l),now:()=>now,sweep:1e9,heartbeat:1e9});
  try{
    const g=lg.create(LEAD,{}),t=lg.createToken(LEAD,g.id);
    now+=15*60000+1;
    assert.throws(()=>lg.joinByToken(A,t.token),e=>e.status===404);
    assert.throws(()=>lg.joinByToken(OUTSIDER,t.token),e=>e.status===403);
    lg.sweep();assert.equal(JSON.parse(db.prepare('SELECT body FROM live_groups').get().body).tokens.length,0,'expired codes are dropped');
    // Only the hash is stored.
    const t2=lg.createToken(LEAD,g.id);assert.ok(!db.prepare('SELECT body FROM live_groups').get().body.includes(t2.token));
  }finally{lg.close();}
});

test('control mode: lead only, or anyone; only the lead changes it',async()=>{
  const g=await group(LEAD,[A]);
  assert.equal((await call(`${G}/${g.id}/command`,A,{body:{type:'start'}})).status,403);
  assert.equal((await call(`${G}/${g.id}/control`,A,{method:'PUT',body:{control:'anyone'}})).status,403);
  assert.equal((await call(`${G}/${g.id}/control`,LEAD,{method:'PUT',body:{control:'everyone'}})).status,400);
  assert.equal((await call(`${G}/${g.id}/control`,LEAD,{method:'PUT',body:{control:'anyone'}})).body.control,'anyone');
  assert.equal((await call(`${G}/${g.id}/command`,A,{body:{type:'start'}})).status,200);
  assert.equal((await call(`${G}/${g.id}/command`,B,{body:{type:'pause'}})).status,404,'not in the group');
  assert.equal((await call(`${G}/${g.id}/command`,A,{body:{type:'stop'}})).status,400);
  await call(`${G}/${g.id}/control`,LEAD,{method:'PUT',body:{control:'lead'}});
  assert.equal((await call(`${G}/${g.id}/command`,A,{body:{type:'pause'}})).status,403);
  assert.equal((await call(`${G}/${g.id}/command`,LEAD,{body:{type:'pause'}})).status,200);
  await end(g.id,LEAD);
});

test('start, pause and resume reach everyone over SSE in seq order with server time; duplicates are not sent again',async()=>{
  const g=await group(LEAD,[A],'anyone');
  const s=stream(`${G}/${g.id}/live?client=a-tab-0001`,A);assert.equal(await s.ready,200);
  const hello=await s.next('hello');assert.equal(hello.id,g.id);assert.equal(hello.hike.seq,0);assert.ok(hello.serverTime>0);
  const before=Date.now();
  const started=(await call(`${G}/${g.id}/command`,LEAD,{body:{type:'start',commandId:'lead-1'}})).body;
  assert.equal(started.seq,1);assert.equal(started.state,'running');assert.equal(started.duplicate,false);
  const ev1=await s.next('command');assert.deepEqual({seq:ev1.seq,type:ev1.type,by:ev1.by,state:ev1.state},{seq:1,type:'start',by:LEAD,state:'running'});
  assert.ok(ev1.at>=before&&ev1.at<=Date.now(),'server time');
  // A retried request and a second tap (pause while paused) are answered but not broadcast.
  assert.equal((await call(`${G}/${g.id}/command`,LEAD,{body:{type:'start',commandId:'lead-1'}})).body.duplicate,true);
  const paused=(await call(`${G}/${g.id}/command`,A,{body:{type:'pause',commandId:'a-1'}})).body;assert.equal(paused.seq,2);
  const dup=(await call(`${G}/${g.id}/command`,LEAD,{body:{type:'pause',commandId:'lead-2'}})).body;assert.deepEqual(bare(dup),{seq:2,type:'pause',state:'paused',duplicate:true});assert.ok(dup.serverTime>0&&dup.epoch>0);
  assert.deepEqual(bare((await call(`${G}/${g.id}/command`,LEAD,{body:{type:'start'}})).body),{seq:2,type:'start',state:'paused',duplicate:true},'start while paused is a no-op, answered as itself');
  await wait(2000);// one new command per member every 2 s
  const resumed=(await call(`${G}/${g.id}/command`,LEAD,{body:{type:'resume'}})).body;assert.equal(resumed.seq,3);
  const ev2=await s.next('command'),ev3=await s.next('command');
  assert.deepEqual([ev2.seq,ev2.type,ev3.seq,ev3.type],[2,'pause',3,'resume']);assert.ok(ev2.at<=ev3.at);
  await wait(100);assert.equal(s.events.filter(e=>e.event==='command').length,3,'no duplicate was re-emitted');
  const snap=(await call(`${G}/${g.id}`,A)).body;assert.deepEqual(snap.hike.events.map(e=>[e.seq,e.type]),[[1,'start'],[2,'pause'],[3,'resume']]);
  assert.equal(snap.hike.events[0].commandId,undefined,'command ids stay on the server');
  assert.equal((await call(`${G}/${g.id}/command`,LEAD,{body:{type:'resume'}})).body.duplicate,true);
  assert.equal((await call(`${G}/${g.id}/command`,LEAD,{body:{type:'start',commandId:'bad id!'}})).status,400);
  await end(g.id,LEAD);
  const ended=await s.next('ended');assert.equal(ended.by,LEAD);assert.ok(ended.at>=resumed.at);
  assert.equal((await s.next('gone')).reason,'ended');await s.next('end');
});

test('a command before the start is refused', async()=>{
  const g=await group(LEAD);
  assert.equal((await call(`${G}/${g.id}/command`,LEAD,{body:{type:'pause'}})).status,409);
  assert.equal((await call(`${G}/${g.id}/command`,LEAD,{body:{type:'resume'}})).status,409);
  await end(g.id,LEAD);
});

test('positions reach the group only; vitals only from members who opted in; one position per 5 s',async()=>{
  const g=await group(LEAD,[A,B]);
  const lead=stream(`${G}/${g.id}/live?client=lead-tab-01`,LEAD);assert.equal(await lead.ready,200);await lead.next('hello');
  assert.equal(await stream(`${G}/${g.id}/live?client=c-tab-0001`,C).ready,404,'a server member outside the group cannot listen');
  assert.equal(await stream(`${G}/${g.id}/live?client=x-tab-0001`,OUTSIDER).ready,401);
  assert.equal(await stream(`${G}/${g.id}/live?client=x`,LEAD).ready,400,'a client id is required');
  const vitals={heartRate:120,pace:540,distance:1500,elevation:2100};
  // B has not opted in: the vitals are dropped.
  const b=await call(`${G}/${g.id}/position`,B,{body:{lat:37.75,lng:-119.58,vitals}});assert.equal(b.status,200);assert.equal(b.body.vitals,false);
  const pb=await lead.next('position');assert.equal(pb.login,B);assert.deepEqual(pb.position,{lat:37.75,lng:-119.58});assert.equal(pb.vitals,null);
  assert.equal((await call(`${G}/${g.id}`,LEAD)).body.members.find(m=>m.login===B).vitals,null);
  // A opts in.
  const opted=await call(`${G}/${g.id}/vitals`,A,{method:'PUT',body:{share:true}});assert.equal(opted.body.members.find(m=>m.login===A).sharesVitals,true);
  assert.equal((await lead.next('group')).members.find(m=>m.login===A).sharesVitals,true);
  const a=await call(`${G}/${g.id}/position`,A,{body:{lat:37.76,lng:-119.585,alt:2100,accuracy:5,heading:90,speed:1.2,vitals}});assert.equal(a.body.vitals,true);
  const pa=await lead.next('position');assert.deepEqual(pa.vitals,vitals);assert.equal(pa.position.alt,2100);
  // Throttled.
  assert.equal((await call(`${G}/${g.id}/position`,A,{body:{lat:37.76,lng:-119.585}})).status,429);
  // Invalid input: nothing stored, nothing sent, and no throttle slot used.
  for(const bad of [{lat:91,lng:0},{lat:'37',lng:0},{lng:0},{lat:1,lng:1,extra:1},{lat:1,lng:1,vitals:{heartRate:9999}},{lat:1,lng:1,vitals:{secret:1}},[1,2]])
    assert.equal((await call(`${G}/${g.id}/position`,C,{body:bad})).status,404,'outsider first');
  for(const bad of [{lat:91,lng:0},{lat:'37',lng:0},{lng:0},{lat:1,lng:1,extra:1},{lat:1,lng:1,vitals:{heartRate:9999}},{lat:1,lng:1,vitals:{secret:1}},[1,2]])
    assert.equal((await call(`${G}/${g.id}/position`,LEAD,{body:bad})).status,400,JSON.stringify(bad));
  assert.equal((await call(`${G}/${g.id}/position`,LEAD,{body:{lat:1,lng:1,pad:'x'.repeat(3000)}})).status,413,'small bodies only');
  assert.equal((await call(`${G}/${g.id}/position`,LEAD,{body:{lat:37.7,lng:-119.5}})).status,200);
  assert.equal((await call(`${G}/${g.id}/position`,C,{body:{lat:37.7,lng:-119.5}})).status,404,'outside the group');
  // Opting out clears the last vitals at once.
  await call(`${G}/${g.id}/vitals`,A,{method:'PUT',body:{share:false}});
  assert.equal((await call(`${G}/${g.id}`,B)).body.members.find(m=>m.login===A).vitals,null);
  assert.equal((await call(`${G}/${g.id}/vitals`,A,{method:'PUT',body:{share:'yes'}})).status,400);
  const snap=(await call(`${G}/${g.id}`,B)).body;assert.deepEqual(snap.members.find(m=>m.login===B).position,{lat:37.75,lng:-119.58});
  assert.equal(snap.members.find(m=>m.login===B).stale,false);
  lead.close();await end(g.id,LEAD);
  assert.equal((await call(`${G}/${g.id}`,A)).body.members.every(m=>m.position===null&&m.vitals===null),true,'an ended group keeps no positions');
});

test('a member who leaves stops hearing the group; a leaving lead hands over to the earliest-joined member',async()=>{
  const g=await group(LEAD,[A,B]);const t=(await call(`${G}/${g.id}/join-tokens`,LEAD,{method:'POST'})).body;
  await call(`${G}/${g.id}/invites`,LEAD,{body:{login:C}});
  const sb=stream(`${G}/${g.id}/live?client=b-tab-0001`,B);await sb.ready;await sb.next('hello');
  const sa=stream(`${G}/${g.id}/live?client=a-tab-0001`,A);await sa.ready;await sa.next('hello');
  assert.equal((await call(`${G}/${g.id}/leave`,B,{method:'POST'})).status,200);
  assert.equal((await sb.next('gone')).reason,'left');await sb.next('end');
  assert.deepEqual((await sa.next('group')).members.map(m=>m.login),[LEAD,A]);
  assert.equal((await call(`${G}/${g.id}`,B)).status,404);
  assert.equal((await call(`${G}/${g.id}/leave`,LEAD,{method:'POST'})).status,200);
  const handed=await sa.next('group');assert.equal(handed.lead,A);assert.deepEqual(handed.members.map(m=>m.login),[A]);
  assert.deepEqual(handed.invites,[],'the old lead’s invitations end with the hand-over');
  assert.equal((await call(`${G}/${g.id}/accept`,C,{method:'POST'})).status,404);
  assert.equal((await call(`${G}/join`,C,{body:{token:t.token}})).status,404,'the old lead’s join codes end with the hand-over');
  // Transfer: only the lead, only to a member.
  await call(`${G}/${g.id}/invites`,A,{body:{login:C}});await call(`${G}/${g.id}/accept`,C,{method:'POST'});
  assert.equal((await call(`${G}/${g.id}/lead`,C,{body:{login:C}})).status,403);
  assert.equal((await call(`${G}/${g.id}/lead`,A,{body:{login:B}})).status,400);
  assert.equal((await call(`${G}/${g.id}/lead`,A,{body:{login:C}})).body.lead,C);
  assert.equal((await call(`${G}/${g.id}/end`,A,{method:'POST'})).status,403,'only the lead ends it');
  // The last one out ends the group.
  await call(`${G}/${g.id}/leave`,A,{method:'POST'});
  const sc=stream(`${G}/${g.id}/live?client=c-tab-0001`,C);await sc.ready;await sc.next('hello');
  assert.equal((await call(`${G}/${g.id}/leave`,C,{method:'POST'})).status,200);
  assert.equal((await sc.next('gone')).reason,'left');
  assert.equal((await call(`${G}/mine`,C)).body.group,null);
});

test('a group holds at most 30 people',async()=>{
  const g=(await call(G,CROWD[0],{body:{}})).body,t=(await call(`${G}/${g.id}/join-tokens`,CROWD[0],{method:'POST'})).body;
  for(const m of CROWD.slice(1))assert.equal((await call(`${G}/join`,m,{body:{token:t.token}})).status,200);
  assert.equal((await call(`${G}/${g.id}`,CROWD[0])).body.members.length,30);
  assert.equal((await call(`${G}/join`,A,{body:{token:t.token}})).status,409);
  assert.equal((await call(`${G}/${g.id}/invites`,CROWD[0],{body:{login:A}})).status,200);
  assert.equal((await call(`${G}/${g.id}/accept`,A,{method:'POST'})).status,409);
  for(let i=0;i<4;i++)await call(`${G}/${g.id}/join-tokens`,CROWD[0],{method:'POST'});
  assert.equal((await call(`${G}/${g.id}/join-tokens`,CROWD[0],{method:'POST'})).status,429,'at most 5 open join codes');
  await end(g.id,CROWD[0]);
});

test('every endpoint needs a signed-in server member who is in the group',async()=>{
  const g=await group(LEAD,[A]),id=g.id;
  const routes=[['GET',G+'/mine'],['POST',G],['POST',G+'/join',{token:'0'.repeat(64)}],['GET',`${G}/${id}`],['POST',`${G}/${id}/invites`,{login:B}],
    ['DELETE',`${G}/${id}/invites/${encodeURIComponent(A)}`],['POST',`${G}/${id}/accept`],['POST',`${G}/${id}/decline`],['POST',`${G}/${id}/join-tokens`],
    ['DELETE',`${G}/${id}/join-tokens/abcd`],['PUT',`${G}/${id}/control`,{control:'anyone'}],['POST',`${G}/${id}/command`,{type:'start'}],
    ['POST',`${G}/${id}/position`,{lat:1,lng:1}],['PUT',`${G}/${id}/vitals`,{share:true}],['POST',`${G}/${id}/leave`],['POST',`${G}/${id}/end`],
    ['POST',`${G}/${id}/lead`,{login:B}],['GET',`${G}/${id}/live?client=nobody-0001`]];
  for(const [method,path,body] of routes){
    assert.equal((await call(path,'',{method,body})).status,401,`${method} ${path} without a login`);
    assert.equal((await call(path,OUTSIDER,{method,body})).status,401,`${method} ${path} by someone not on the server`);
  }
  // A server member outside the group learns nothing and changes nothing.
  for(const [method,path,body] of routes.slice(3).filter(([,p])=>!/accept|decline/.test(p))){
    const r=path.includes('/live?')?{status:await stream(path,C).ready}:await call(path,C,{method,body});
    assert.equal(r.status,404,`${method} ${path} by a non-member: ${JSON.stringify(r.body)}`);
  }
  assert.equal((await call(`${G}/${id}`,LEAD)).body.members.length,2);
  assert.equal((await call(`${G}/${id}/accept`,C,{method:'POST'})).status,404);
  assert.equal((await call(`${G}/${id}/position`,LEAD,{method:'GET'})).status,405);
  await end(id,LEAD);
});

// A stream as lib/live.mjs sees it.
function fake(){const res=Object.assign(new EventEmitter(),{out:'',destroyed:false,writableEnded:false,writableLength:0,writeHead(){},flushHeaders(){},
  write(t){this.out+=t;return true;},end(){this.writableEnded=true;this.emit('close');},destroy(){this.destroyed=true;this.emit('close');}});return {req:new EventEmitter(),res};}
const events=s=>s.res.out.trim().split('\n\n').map(e=>({event:e.match(/^event: (.*)$/m)?.[1],...unstamp(JSON.parse(e.match(/^data: (.*)$/m)?.[1]||'null'))}));

test('someone removed from the server mid-hike is cut off at once and never sent another position',()=>{
  const db=new DatabaseSync(':memory:'),members=new Set([LEAD,A,B]);let now=1_000_000;
  const lg=new LiveGroups(db,{isMember:l=>members.has(l),now:()=>now,sweep:1e9,heartbeat:1e9});
  try{
    const g=lg.create(LEAD,{});lg.invite(LEAD,g.id,A);lg.accept(A,g.id);lg.invite(LEAD,g.id,B);lg.accept(B,g.id);
    const sa=fake(),sb=fake();lg.stream(A,g.id,sa.req,sa.res,'a-client-1');lg.stream(B,g.id,sb.req,sb.res,'b-client-1');
    members.delete(B);
    lg.position(LEAD,g.id,{lat:37,lng:-119});
    assert.equal(sb.res.writableEnded,true);assert.equal(events(sb).at(-1).data.reason,'access');
    assert.ok(!events(sb).some(e=>e.event==='position'),'no position after removal');
    assert.ok(events(sa).some(e=>e.event==='position'));
    assert.throws(()=>lg.get(B,g.id),e=>e.status===403);
    // The heartbeat recheck does the same without any event.
    members.delete(A);lg.streams.recheck(true);assert.equal(sa.res.writableEnded,true);
    // At the next start they leave the group; a removed lead hands over.
    members.delete(LEAD);members.add(A);lg.prune();
    assert.equal(lg.get(A,g.id).lead,A);assert.deepEqual(lg.get(A,g.id).members.map(m=>m.login),[A]);
  }finally{lg.close();}
});

test('stale after 2 minutes without an update; ended groups are removed after the grace period',()=>{
  const db=new DatabaseSync(':memory:'),members=new Set([LEAD,A]);let now=1_000_000;
  const lg=new LiveGroups(db,{isMember:l=>members.has(l),now:()=>now,grace:60000,sweep:1e9,heartbeat:1e9});
  try{
    const g=lg.create(LEAD,{});lg.invite(LEAD,g.id,A);lg.accept(A,g.id);
    const s=fake();lg.stream(LEAD,g.id,s.req,s.res,'lead-client');
    lg.position(A,g.id,{lat:37,lng:-119});now+=1000;
    assert.throws(()=>lg.position(A,g.id,{lat:37,lng:-119}),e=>e.status===429);
    now+=120001;lg.sweep();
    assert.deepEqual(events(s).filter(e=>e.event==='stale').map(e=>e.data.login),[A]);
    assert.equal(lg.get(LEAD,g.id).members.find(m=>m.login===A).stale,true);
    lg.sweep();assert.equal(events(s).filter(e=>e.event==='stale').length,1,'said once');
    lg.position(A,g.id,{lat:37,lng:-119});assert.equal(lg.get(LEAD,g.id).members.find(m=>m.login===A).stale,false);
    lg.end(LEAD,g.id);
    now+=59000;lg.sweep();assert.equal(lg.get(A,g.id).hike.state,'ended');
    now+=2000;lg.sweep();assert.throws(()=>lg.get(A,g.id),e=>e.status===404);
    assert.equal(db.prepare('SELECT count(*) AS n FROM live_groups').get().n,0);
  }finally{lg.close();}
});

test('a restart mid-hike keeps the group, its control mode, hike state and seq, but no positions',async()=>{
  const g=await group(LEAD,[A],'anyone');
  await call(`${G}/${g.id}/invites`,LEAD,{body:{login:B}});
  await call(`${G}/${g.id}/vitals`,A,{method:'PUT',body:{share:true}});
  await call(`${G}/${g.id}/command`,LEAD,{body:{type:'start'}});await call(`${G}/${g.id}/command`,A,{body:{type:'pause'}});
  await call(`${G}/${g.id}/position`,A,{body:{lat:37.7,lng:-119.5,vitals:{heartRate:100}}});
  const db=new DatabaseSync(join(dir,'routes.sqlite'));
  try{assert.ok(!db.prepare('SELECT body FROM live_groups WHERE id=?').get(g.id).body.includes('37.7'),'positions are never stored');}finally{db.close();}
  await stop();await start([LEAD,A,B,C,...CROWD]);
  const snap=(await call(`${G}/${g.id}`,A)).body;
  assert.equal(snap.control,'anyone');assert.equal(snap.hike.state,'paused');assert.equal(snap.hike.seq,2);assert.equal(snap.lead,LEAD);
  assert.deepEqual(snap.invites.map(i=>i.login),[B]);assert.equal(snap.members.find(m=>m.login===A).sharesVitals,true);
  assert.ok(snap.members.every(m=>m.position===null&&m.vitals===null));
  assert.equal((await call(`${G}/${g.id}/command`,A,{body:{type:'resume'}})).body.seq,3,'seq carries on');
  // Removed from the server across a restart: they leave their group.
  await stop();await start([LEAD,B,C,...CROWD]);
  assert.deepEqual((await call(`${G}/${g.id}`,LEAD)).body.members.map(m=>m.login),[LEAD]);
  await end(g.id,LEAD);
  await stop();await start([LEAD,A,B,C,...CROWD]);
});

test('the lead removes a member: cut off at once, and no way back in by code until invited again',async()=>{
  const g=await group(LEAD,[A,B]);const t=(await call(`${G}/${g.id}/join-tokens`,LEAD,{method:'POST'})).body;
  const sa=stream(`${G}/${g.id}/live?client=a-tab-0002`,A);await sa.ready;await sa.next('hello');
  const sb=stream(`${G}/${g.id}/live?client=b-tab-0002`,B);await sb.ready;await sb.next('hello');
  assert.equal((await call(`${G}/${g.id}/members/${encodeURIComponent(B)}`,A,{method:'DELETE'})).status,403,'only the lead');
  assert.equal((await call(`${G}/${g.id}/members/${encodeURIComponent(LEAD)}`,LEAD,{method:'DELETE'})).status,400,'not themselves');
  assert.equal((await call(`${G}/${g.id}/members/${encodeURIComponent(C)}`,LEAD,{method:'DELETE'})).status,404);
  const removed=await call(`${G}/${g.id}/members/${encodeURIComponent(A)}`,LEAD,{method:'DELETE'});
  assert.equal(removed.status,200);assert.deepEqual(removed.body.members.map(m=>m.login),[LEAD,B]);
  assert.equal((await sa.next('gone')).reason,'access');await sa.next('end');
  assert.deepEqual((await sb.next('group')).members.map(m=>m.login),[LEAD,B]);
  await call(`${G}/${g.id}/position`,LEAD,{body:{lat:37,lng:-119}});await sb.next('position');
  assert.ok(!sa.events.some(e=>e.event==='position'),'no position after removal');
  assert.equal((await call(`${G}/${g.id}`,A)).status,404);
  assert.equal((await call(`${G}/join`,A,{body:{token:t.token}})).status,403,'the code no longer lets them in');
  assert.equal((await call(`${G}/${g.id}/leave`,B,{method:'POST'})).status,200);
  assert.equal((await call(`${G}/join`,B,{body:{token:t.token}})).status,200,'someone who left of their own accord may come back');
  // Invited again: unblocked.
  await call(`${G}/${g.id}/invites`,LEAD,{body:{login:A}});
  assert.equal((await call(`${G}/${g.id}/accept`,A,{method:'POST'})).status,200);
  await end(g.id,LEAD);
});

test('prototype keys are refused cleanly',async()=>{
  const g=await group(LEAD);
  for(const body of ['{"lat":1,"lng":1,"__proto__":1}','{"lat":1,"lng":1,"constructor":1}','{"lat":1,"lng":1,"vitals":{"toString":1}}'])
    {const r=await call(`${G}/${g.id}/position`,LEAD,{body:JSON.parse(body)});assert.equal(r.status,400,body);assert.match(r.body.error,/^Invalid/);}
  for(const type of ['__proto__','constructor','toString','hasOwnProperty']){const r=await call(`${G}/${g.id}/command`,LEAD,{body:{type}});assert.equal(r.status,400,type);assert.match(r.body.error,/^Command must be start, pause, resume/);}
  await end(g.id,LEAD);
});

test('commands are rate-limited per member, and many pauses never lock the hike',()=>{
  let now=1_000_000;const db=new DatabaseSync(':memory:'),members=new Set([LEAD,A]);
  const lg=new LiveGroups(db,{isMember:l=>members.has(l),now:()=>now,sweep:1e9,heartbeat:1e9});
  try{
    const g=lg.create(LEAD,{control:'anyone'});lg.invite(LEAD,g.id,A);lg.accept(A,g.id);
    lg.command(A,g.id,{type:'start'});now+=100;
    assert.throws(()=>lg.command(A,g.id,{type:'pause'}),e=>e.status===429);
    assert.equal(lg.command(A,g.id,{type:'start'}).duplicate,true,'a no-op is answered, not limited');
    lg.command(LEAD,g.id,{type:'pause'});
    for(let i=0;i<700;i++){now+=2000;lg.command(A,g.id,{type:i%2?'pause':'resume'});}
    const snap=lg.get(LEAD,g.id);
    assert.equal(snap.hike.seq,702);assert.equal(snap.hike.events.length,500);assert.equal(snap.hike.events.at(-1).seq,702);
    assert.equal(snap.hike.state,'paused');assert.equal(snap.hike.startedAt,1_000_000);assert.equal(snap.hike.pausedMs,350*2000);
    now+=2000;assert.equal(lg.command(A,g.id,{type:'resume'}).seq,703,'still accepts commands');
  }finally{lg.close();}
});

test('a command whose save fails changes nothing and is not sent',()=>{
  let now=1_000_000,broken=false;const real=new DatabaseSync(':memory:'),members=new Set([LEAD]);
  const db={exec:q=>real.exec(q),prepare:q=>{const st=real.prepare(q);return /^INSERT/.test(q)&&broken?{run(){throw Error('disk I/O error');}}:st;}};
  const lg=new LiveGroups(db,{isMember:l=>members.has(l),now:()=>now,sweep:1e9,heartbeat:1e9});
  try{
    const g=lg.create(LEAD,{}),s=fake();lg.stream(LEAD,g.id,s.req,s.res,'lead-client');
    broken=true;assert.throws(()=>lg.command(LEAD,g.id,{type:'start'}),/disk/);
    const snap=lg.get(LEAD,g.id);assert.equal(snap.hike.seq,0);assert.equal(snap.hike.state,'idle');assert.equal(snap.hike.events.length,0);
    assert.ok(!events(s).some(e=>e.event==='command'));
    broken=false;assert.equal(lg.command(LEAD,g.id,{type:'start'}).seq,1,'the retry gets seq 1');
  }finally{lg.close();}
});

test('vitals are sent only with the position they came with',()=>{
  let now=1_000_000;const db=new DatabaseSync(':memory:'),members=new Set([LEAD,A]);
  const lg=new LiveGroups(db,{isMember:l=>members.has(l),now:()=>now,sweep:1e9,heartbeat:1e9});
  try{
    const g=lg.create(LEAD,{});lg.invite(LEAD,g.id,A);lg.accept(A,g.id);lg.setVitals(A,g.id,true);
    const s=fake();lg.stream(LEAD,g.id,s.req,s.res,'lead-client');
    lg.position(A,g.id,{lat:37,lng:-119,vitals:{heartRate:120}});now+=5000;
    lg.position(A,g.id,{lat:37.001,lng:-119});
    assert.deepEqual(events(s).filter(e=>e.event==='position').map(e=>e.data.vitals),[{heartRate:120},null]);
    const m=lg.get(LEAD,g.id).members.find(x=>x.login===A);assert.deepEqual(m.vitals,{heartRate:120});assert.equal(m.vitalsAt,1_000_000,'the last vitals say when they arrived');
  }finally{lg.close();}
});

// ---- Batch 1: guide and safety features on the command bus ----
function bus({control='lead'}={}){
  let now=1_000_000;const db=new DatabaseSync(':memory:'),members=new Set([LEAD,A,B,C]);
  const opts={isMember:l=>members.has(l),now:()=>now,sweep:1e9,heartbeat:1e9,grace:60000};
  const lg=new LiveGroups(db,opts);
  const g=lg.create(LEAD,{control});lg.invite(LEAD,g.id,A);lg.accept(A,g.id);lg.invite(LEAD,g.id,B);lg.accept(B,g.id);
  return {lg,db,id:g.id,opts,tick:ms=>{now+=ms;},get now(){return now;},
    listen(login,client=login.split('@')[0]+'-client'){const s=fake();lg.stream(login,g.id,s.req,s.res,client);return s;}};
}
// A plain validation error has no status: the server answers it with 400.
const status=n=>e=>e.status===n;
// Incident ids: the current SOS of a person, or the regroup point; NOID names nothing.
const NOID='0'.repeat(32),sosOf=(lg,id,who)=>lg.groups.get(id).sos.get(who)?.id??NOID,rgOf=(lg,id)=>lg.groups.get(id).regroup?.id??NOID;
const sig=s=>events(s).filter(e=>e.event==='signal').map(e=>e.data);

// What the group told its streams (works with no stream open: an open stream now counts as activity).
function spy(lg){const sent=[],orig=lg.streams.broadcast.bind(lg.streams);lg.streams.broadcast=(room,event,data,only)=>{sent.push({event,data});return orig(room,event,data,only);};return sent;}
const endedOf=sent=>sent.find(e=>e.event==='ended')?.data;

test('inactivity while idle: 5 h without a member request ends the group (reason inactive), purged after the grace period',()=>{
  const t=bus();const {lg,db,id}=t,sent=spy(lg),raw=()=>lg.groups.get(id);
  try{
    t.tick(4*3600000);lg.position(B,id,{lat:37,lng:-119});// activity resets the clock
    t.tick(4*3600000);lg.get(A,id);// so does any request from a member
    t.tick(5*3600000-1);lg.sweep();assert.equal(raw().endedAt,null,'not yet');
    t.tick(1);lg.sweep();
    assert.deepEqual(endedOf(sent),{at:t.now,by:null,reason:'inactive'});
    assert.equal(lg.get(A,id).hike.state,'ended');assert.equal(lg.mine(A).group,null);
    t.tick(60000);lg.sweep();assert.throws(()=>lg.get(A,id),status(404));
    assert.equal(db.prepare('SELECT count(*) AS n FROM live_groups').get().n,0,'purged as on a normal end');
  }finally{lg.close();}
});

test('inactivity once started: running or paused, the group lasts 24 h without activity, not 5 h',()=>{
  for(const paused of [false,true]){
    const t=bus();const {lg,id}=t,sent=spy(lg),raw=()=>lg.groups.get(id);
    try{
      lg.command(LEAD,id,{type:'start'});if(paused){t.tick(2000);lg.command(LEAD,id,{type:'pause'});}
      t.tick(6*3600000);lg.sweep();assert.equal(raw().endedAt,null,'an active hike is not ended after 5 h');
      t.tick(18*3600000-1);lg.sweep();assert.equal(raw().endedAt,null);
      t.tick(1);lg.sweep();assert.equal(endedOf(sent).reason,'inactive');
    }finally{lg.close();}
  }
});

test('an open live stream counts as activity, but every group ends 48 h after creation (reason expired)',()=>{
  const t=bus();const {lg,id}=t,sent=spy(lg),raw=()=>lg.groups.get(id);
  try{
    const s=t.listen(A);
    for(let h=0;h<47;h++){t.tick(3600000);lg.sweep();}
    assert.equal(raw().endedAt,null,'a live stream keeps an idle group going');
    t.tick(3600000);lg.sweep();
    assert.deepEqual(endedOf(sent),{at:t.now,by:null,reason:'expired'});assert.equal(s.res.writableEnded,true);
  }finally{lg.close();}
  // A dead connection is not activity.
  const u=bus();
  try{const d=u.listen(A);d.res.destroyed=true;u.tick(5*3600000);u.lg.sweep();assert.notEqual(u.lg.groups.get(u.id).endedAt,null);}finally{u.lg.close();}
});

test('a normal end says reason ended',()=>{
  const t=bus();const {lg,id}=t;
  try{const s=t.listen(A);lg.end(LEAD,id);assert.deepEqual(events(s).find(e=>e.event==='ended').data,{at:t.now,by:LEAD,reason:'ended'});}finally{lg.close();}
});

test('command ids: a repeat must have the same type (else 400); remembered per member, the last 10 each',()=>{
  const t=bus({control:'anyone'});const {lg,id}=t;
  try{
    lg.command(A,id,{type:'regroup',lat:37,lng:-119,commandId:'x1'});
    assert.throws(()=>lg.command(A,id,{type:'sos',lat:37,lng:-119,commandId:'x1'}),status(undefined),'same id, other type');
    assert.throws(()=>lg.command(A,id,{type:'start',commandId:'x1'}),status(undefined));
    assert.equal(lg.command(A,id,{type:'regroup',lat:1,lng:1,commandId:'x1'}).duplicate,true);
    assert.equal(lg.command(B,id,{type:'sos',lat:37,lng:-119,commandId:'x1'}).duplicate,false,'ids are per person');
    lg.command(A,id,{type:'start',commandId:'h1'});
    t.tick(2000);assert.throws(()=>lg.command(A,id,{type:'pause',commandId:'h1'}),status(undefined),'a hike command id too');
    assert.equal(lg.command(A,id,{type:'start',commandId:'h1'}).duplicate,true);
    for(let i=0;i<10;i++){t.tick(2000);lg.command(A,id,{type:'regroup',lat:37,lng:-119,commandId:'r'+i});}
    t.tick(2000);assert.equal(lg.command(A,id,{type:'regroup',lat:37,lng:-119,commandId:'x1'}).duplicate,false,'only the last 10 are kept');
    assert.equal(lg.command(A,id,{type:'regroup',lat:37,lng:-119,commandId:'r9'}).duplicate,true);
    assert.ok([...lg.groups.get(id).recent.values()].every(l=>l.length<=10));
  }finally{lg.close();}
});

test('rate limits survive leaving and rejoining, and go when the group ends; clears are never throttled',()=>{
  const t=bus();const {lg,id}=t;
  try{
    lg.command(A,id,{type:'sos',lat:37,lng:-119});lg.position(A,id,{lat:37,lng:-119});
    lg.leave(A,id);lg.invite(LEAD,id,A);lg.accept(A,id);
    assert.throws(()=>lg.command(A,id,{type:'sos',lat:37,lng:-119}),status(429),'SOS limit kept');
    assert.throws(()=>lg.position(A,id,{lat:37,lng:-119}),status(429),'position limit kept');
    lg.command(LEAD,id,{type:'start'});lg.leave(LEAD,id);assert.equal(lg.get(B,id).lead,B,'the lead hands over to B');
    lg.invite(B,id,LEAD);lg.accept(LEAD,id);lg.transfer(B,id,LEAD);
    lg.setControl(LEAD,id,'anyone');assert.throws(()=>lg.command(LEAD,id,{type:'pause'}),status(429),'command limit kept');
    // Clears: no slot used, none needed.
    lg.command(LEAD,id,{type:'regroup',lat:37,lng:-119});
    assert.equal(lg.command(LEAD,id,{type:'regroup-clear',id:rgOf(lg,id)}).duplicate,false,'right after a regroup');
    assert.throws(()=>lg.command(LEAD,id,{type:'regroup',lat:37,lng:-119}),status(429),'a clear does not reset the regroup limit');
    lg.command(B,id,{type:'sos',lat:37,lng:-119});t.tick(10000);lg.command(A,id,{type:'sos',lat:37,lng:-119});
    assert.equal(lg.command(LEAD,id,{type:'sos-clear',login:A,id:sosOf(lg,id,A)}).duplicate,false);
    assert.equal(lg.command(LEAD,id,{type:'sos-clear',login:B,id:sosOf(lg,id,B)}).duplicate,false,'two clears in a row');
    assert.ok(lg.groups.get(id).slots.size>0);lg.end(LEAD,id);assert.equal(lg.groups.get(id).slots.size,0,'cleared at the end');
    assert.equal(lg.groups.get(id).recent.size,0);
  }finally{lg.close();}
});

test('regroup notes refuse format characters: zero-width, direction marks, tags, lone surrogates',()=>{
  const t=bus();const {lg,id}=t;
  try{
    for(const note of ['a​b','a‎b','a‮b','a⁦b','a\u{E0041}b','a\ud800b','a\udc00','a﻿b','a­b','a b'])
      assert.throws(()=>lg.command(LEAD,id,{type:'regroup',lat:37,lng:-119,note}),status(undefined),JSON.stringify(note));
    assert.equal(lg.command(LEAD,id,{type:'regroup',lat:37,lng:-119,note:'Säddle 🏔️ at 3 pm — wait'}).note,'Säddle 🏔️ at 3 pm — wait');
  }finally{lg.close();}
});

test('reproduction: a clear with nothing to clear, replayed after a new SOS, leaves the new SOS alone',()=>{
  const t=bus();const {lg,id}=t;
  try{
    const s=t.listen(B);
    assert.equal(lg.command(A,id,{type:'sos-clear',login:A,id:NOID,commandId:'clr-1'}).duplicate,true,'nothing to clear');
    lg.command(A,id,{type:'sos',lat:37,lng:-119});
    assert.equal(lg.command(A,id,{type:'sos-clear',login:A,id:NOID,commandId:'clr-1'}).duplicate,true,'the replay stays a no-op');
    assert.deepEqual(lg.get(B,id).sos.map(x=>x.login),[A],'the SOS stays');
    assert.ok(!sig(s).some(e=>e.type==='sos-clear'));
    // The same for regroup-clear, and for settings.
    lg.command(LEAD,id,{type:'regroup-clear',id:NOID,commandId:'rc-1'});lg.command(LEAD,id,{type:'regroup',lat:37,lng:-119});
    assert.equal(lg.command(LEAD,id,{type:'regroup-clear',id:NOID,commandId:'rc-1'}).duplicate,true);assert.notEqual(lg.get(B,id).regroup,null);
    lg.command(LEAD,id,{type:'sweep',threshold:500,commandId:'sw-1'});t.tick(2000);lg.command(LEAD,id,{type:'sweep',threshold:900});
    assert.equal(lg.command(LEAD,id,{type:'sweep',threshold:500,commandId:'sw-1'}).duplicate,true);assert.equal(lg.get(B,id).sweep.threshold,900);
  }finally{lg.close();}
});

test('clears bound by seq act only on that SOS or regroup point',()=>{
  const t=bus();const {lg,id}=t;
  try{
    const first=lg.command(A,id,{type:'sos',lat:37,lng:-119});t.tick(10000);const second=lg.command(A,id,{type:'sos',lat:37.1,lng:-119});
    assert.equal(lg.command(LEAD,id,{type:'sos-clear',login:A,id:first.id,seq:first.seq}).duplicate,true,'an older SOS: the newer one stays');
    assert.equal(lg.get(B,id).sos[0].seq,second.seq);
    for(const seq of [0,-1,1.5,'2',{}])assert.throws(()=>lg.command(LEAD,id,{type:'sos-clear',login:A,id:second.id,seq}),status(undefined),String(seq));
    for(const bad of [undefined,'',second.id.toUpperCase(),second.id+'0',second.seq])assert.throws(()=>lg.command(LEAD,id,{type:'sos-clear',login:A,id:bad}),status(undefined),'id required: '+bad);
    const c=lg.command(LEAD,id,{type:'sos-clear',login:A,id:second.id,seq:second.seq});assert.equal(c.duplicate,false);assert.equal(c.id,second.id);assert.equal(c.cleared,second.seq);
    assert.deepEqual(lg.get(B,id).sos,[]);
    const r1=lg.command(LEAD,id,{type:'regroup',lat:37,lng:-119});t.tick(2000);const r2=lg.command(LEAD,id,{type:'regroup',lat:37.2,lng:-119});
    assert.equal(lg.command(LEAD,id,{type:'regroup-clear',id:r1.id,seq:r1.seq}).duplicate,true);assert.equal(lg.get(B,id).regroup.seq,r2.seq);
    assert.equal(lg.command(LEAD,id,{type:'regroup-clear',id:r2.id,seq:r2.seq}).cleared,r2.seq);assert.equal(lg.get(B,id).regroup,null);
  }finally{lg.close();}
});

test('positions carry an optional recorder state and fix time; absent recorder means unknown',()=>{
  const t=bus();const {lg,id}=t;
  try{
    const s=t.listen(B),pos=()=>events(s).filter(e=>e.event==='position').map(e=>e.data),me=()=>lg.get(B,id).members.find(m=>m.login===A);
    for(const bad of [{recorder:'stopped'},{recorder:1},{fixAt:t.now-10*60000-1},{fixAt:t.now+30001},{fixAt:'soon'},{fixAt:'2026-11-23T14:00'}])
      assert.throws(()=>lg.position(A,id,{lat:37,lng:-119,...bad}),status(undefined),JSON.stringify(bad));
    assert.equal(pos().length,0,'nothing sent, and no throttle slot used');
    lg.position(A,id,{lat:37,lng:-119,recorder:'paused',fixAt:new Date(t.now-60000).toISOString()});
    assert.deepEqual([pos()[0].recorder,pos()[0].fixAt,pos()[0].position],['paused',t.now-60000,{lat:37,lng:-119}],'fixAt and recorder are not part of position');
    assert.deepEqual([me().recorder,me().recorderAt,me().fixAt],['paused',t.now,t.now-60000]);
    t.tick(5000);lg.position(A,id,{lat:37,lng:-119,fixAt:t.now+5000});
    assert.deepEqual([pos()[1].recorder,pos()[1].fixAt],[null,t.now],'absent: unknown; slight skew: now');
    assert.deepEqual([me().recorder,me().recorderAt],[null,null]);
    t.tick(5000);lg.position(A,id,{lat:37,lng:-119,recorder:'running'});assert.equal(pos()[2].fixAt,null);assert.equal(me().recorder,'running');
    lg.end(LEAD,id);const ended=lg.get(A,id).members.find(m=>m.login===A);assert.deepEqual([ended.recorder,ended.fixAt,ended.recorderAt],[null,null,null]);
  }finally{lg.close();}
});

test('SOS acknowledgement: any member but the sender, bound to the SOS seq, once each, removed by a clear',()=>{
  const t=bus();const {lg,id}=t;
  try{
    const s=t.listen(LEAD);const sos=lg.command(A,id,{type:'sos',lat:37,lng:-119});
    assert.throws(()=>lg.command(A,id,{type:'sos-ack',login:A,id:sos.id,seq:sos.seq}),status(403),'not your own');
    assert.throws(()=>lg.command(C,id,{type:'sos-ack',login:A,id:sos.id,seq:sos.seq}),status(404),'members only');
    for(const bad of [{login:A},{id:sos.id},{login:A,seq:sos.seq},{login:A,id:'x'},{login:A,id:sos.id,seq:0},{login:A,id:sos.id,seq:'1'},{login:A,id:sos.id,note:'x'}])
      assert.throws(()=>lg.command(B,id,{type:'sos-ack',...bad}),status(undefined),JSON.stringify(bad));
    const ack=lg.command(B,id,{type:'sos-ack',login:A,id:sos.id});
    assert.deepEqual(sig(s).at(-1),{seq:ack.seq,type:'sos-ack',priority:'sos',at:t.now,by:B,byName:B,login:A,id:sos.id,sos:sos.seq,ackedBy:B,ackedByName:B});
    assert.equal(lg.command(B,id,{type:'sos-ack',login:A,id:sos.id}).duplicate,true,'once per member');
    lg.command(LEAD,id,{type:'sos-ack',login:A,id:sos.id,seq:sos.seq});
    assert.deepEqual(lg.get(B,id).sos[0].ackedBy,[{login:B,name:B},{login:LEAD,name:LEAD}]);
    assert.equal(lg.command(B,id,{type:'sos-ack',login:A,id:NOID,seq:sos.seq}).duplicate,true,'another id: not that SOS');
    assert.equal(lg.command(B,id,{type:'sos-ack',login:LEAD,id:sos.id}).duplicate,true,'no SOS from that person');
    t.tick(10000);const newer=lg.command(A,id,{type:'sos',lat:37.1,lng:-119});
    assert.deepEqual(lg.get(B,id).sos[0].ackedBy,[],'a new SOS starts unacknowledged');
    assert.equal(lg.command(B,id,{type:'sos-ack',login:A,id:sos.id}).duplicate,true,'an ack of the replaced SOS does nothing');
    lg.command(B,id,{type:'sos-ack',login:A,id:newer.id});
    lg.command(LEAD,id,{type:'sos-clear',login:A,id:newer.id});assert.deepEqual(lg.get(B,id).sos,[]);
    const n=sig(s).length;assert.equal(lg.command(LEAD,id,{type:'sos-ack',login:A,id:newer.id}).duplicate,true,'cleared: nothing to acknowledge');
    assert.equal(sig(s).length,n);
  }finally{lg.close();}
});

test('restart: signal seq starts again, but an old ack or clear (old incident id) never touches the new SOS',()=>{
  const t=bus();const {lg,db,id,opts}=t;let lg2;
  try{
    const old=lg.command(A,id,{type:'sos',lat:37,lng:-119}),oldRg=lg.command(LEAD,id,{type:'regroup',lat:37,lng:-119});
    assert.equal(old.seq,1);lg.close();
    lg2=new LiveGroups(db,opts);// SOS and regroup points are memory only: gone with the restart
    assert.deepEqual(lg2.get(B,id).sos,[]);assert.equal(lg2.get(B,id).signalSeq,0);
    const s=fake();lg2.stream(B,id,s.req,s.res,'b-after');
    const now=lg2.command(A,id,{type:'sos',lat:37.5,lng:-119.5,fixAt:t.now-30000}),rg=lg2.command(LEAD,id,{type:'regroup',lat:37.5,lng:-119.5});
    assert.equal(now.seq,old.seq,'the same seq after the restart');assert.notEqual(now.id,old.id,'but a new incident id');
    assert.equal(lg2.command(B,id,{type:'sos-ack',login:A,id:old.id,seq:old.seq}).duplicate,true,'the old ack does nothing');
    assert.equal(lg2.command(LEAD,id,{type:'sos-clear',login:A,id:old.id,seq:old.seq}).duplicate,true,'the old clear does nothing');
    assert.equal(lg2.command(LEAD,id,{type:'regroup-clear',id:oldRg.id,seq:oldRg.seq}).duplicate,true);
    const snap=lg2.get(B,id);
    assert.deepEqual(snap.sos.map(x=>[x.id,x.lat,x.lng,x.fixAt,x.ackedBy.length]),[[now.id,37.5,-119.5,t.now-30000,0]],'SOS stays, anchored at its lat/lng');
    assert.equal(snap.regroup.id,rg.id);
    assert.ok(!sig(s).some(e=>e.type==='sos-ack'||e.type.endsWith('clear')),'nothing sent');
    // id decides: a wrong seq with the right id still acts.
    assert.equal(lg2.command(B,id,{type:'sos-ack',login:A,id:now.id,seq:99}).duplicate,false);
  }finally{lg.close();lg2?.close();}
});

test('server epoch: a counter in the database rises at every start; every snapshot, event and answer carries it',()=>{
  const t=bus();const {lg,db,id,opts}=t;let lg2;
  try{
    const s=t.listen(B);lg.command(A,id,{type:'sos',lat:37,lng:-119});lg.position(A,id,{lat:37,lng:-119});
    const e1={bootId:lg.bootId,epoch:lg.epoch};assert.match(e1.bootId,/^[0-9a-f]{32}$/);assert.ok(Number.isSafeInteger(e1.epoch)&&e1.epoch>=1);
    assert.ok(events(s).length>=3&&events(s).every(e=>e.boot?.bootId===e1.bootId&&e.boot.epoch===e1.epoch),'every event, hello included');
    const snap=lg.get(B,id);assert.equal(snap.bootId,e1.bootId);assert.equal(snap.epoch,e1.epoch);
    const ans=lg.position(B,id,{lat:37,lng:-119});assert.deepEqual([ans.serverTime,ans.epoch,ans.bootId],[t.now,e1.epoch,e1.bootId],'position answers carry serverTime');
    lg.close();lg2=new LiveGroups(db,opts);
    assert.equal(lg2.epoch,e1.epoch+1,'a restart raises the epoch');assert.notEqual(lg2.bootId,e1.bootId);
    const s2=fake();lg2.stream(B,id,s2.req,s2.res,'b-after');
    const sos=lg2.command(A,id,{type:'sos',lat:37.5,lng:-119.5});
    assert.equal(sos.signalSeq,1,'signalSeq starts again...');assert.equal(sos.epoch,e1.epoch+1,'...in a newer epoch');
    const last=sig(s).at(-1),fresh=events(s2).filter(e=>e.event==='signal').at(-1);
    // A client orders by (epoch, signalSeq): the new SOS is newer than anything from the old start, despite seq 1.
    const newer=(a,b)=>a.epoch!==b.epoch?a.epoch>b.epoch:a.seq>b.seq;
    assert.ok(newer({epoch:fresh.boot.epoch,seq:fresh.data.seq},{epoch:e1.epoch,seq:last.seq}));
    assert.equal(events(s).at(-1).event,'gone','the old stream closed with the old start');assert.equal(events(s).at(-1).boot.epoch,e1.epoch);
    lg2.close();const lg3=new LiveGroups(db,opts);try{assert.equal(lg3.epoch,e1.epoch+2);}finally{lg3.close();}
  }finally{lg.close();lg2?.close();}
});

test('receipts name the incident: a retried SOS after a clear answers active false with its original id',()=>{
  const t=bus();const {lg,id}=t;
  try{
    const r=lg.command(A,id,{type:'sos',lat:37.2,lng:-119.2,fixAt:t.now-5000,commandId:'s-1'});
    assert.deepEqual([r.id,r.active,r.lat,r.lng,r.fixAt,r.signalSeq,r.serverTime,r.epoch],[r.id,true,37.2,-119.2,t.now-5000,1,t.now,lg.epoch]);
    const ack=lg.command(B,id,{type:'sos-ack',login:A,id:r.id});assert.deepEqual([ack.id,ack.active,ack.signalSeq],[r.id,true,2]);
    const rg=lg.command(LEAD,id,{type:'regroup',lat:37,lng:-119});assert.deepEqual([rg.id.length,rg.active],[32,true]);
    const rc=lg.command(LEAD,id,{type:'regroup-clear',id:rg.id});assert.deepEqual([rc.id,rc.active,rc.duplicate],[rg.id,false,false]);
    const c=lg.command(LEAD,id,{type:'sos-clear',login:A,id:r.id});assert.deepEqual([c.id,c.active,c.duplicate],[r.id,false,false]);
    const again=lg.command(A,id,{type:'sos',lat:1,lng:1,commandId:'s-1'});
    assert.deepEqual(bare(again),{seq:1,type:'sos',duplicate:true,id:r.id,active:false,lat:37.2,lng:-119.2,fixAt:t.now-5000,signalSeq:5},'your SOS was cleared');
    // Replaced rather than cleared: the same.
    t.tick(10000);const r2=lg.command(A,id,{type:'sos',lat:37,lng:-119,commandId:'s-2'});t.tick(10000);lg.command(A,id,{type:'sos',lat:37,lng:-119});
    const dup=lg.command(A,id,{type:'sos',lat:37,lng:-119,commandId:'s-2'});assert.deepEqual([dup.duplicate,dup.id,dup.active],[true,r2.id,false]);
    const noop=lg.command(B,id,{type:'sos-ack',login:A,id:r2.id});assert.deepEqual([noop.duplicate,noop.id,noop.active],[true,r2.id,false]);
  }finally{lg.close();}
});

test('SOS fixAt: ISO or ms, at most 10 min old, not in the future; sent on with the accuracy',()=>{
  const t=bus();const {lg,id}=t;
  try{
    const s=t.listen(B),iso=ms=>new Date(ms).toISOString();
    for(const fixAt of [t.now-10*60000-1,t.now+30001,iso(t.now+60000),'2026-11-23T14:00','soon',true,{},NaN])
      assert.throws(()=>lg.command(A,id,{type:'sos',lat:37,lng:-119,fixAt}),status(undefined),String(fixAt));
    const r=lg.command(A,id,{type:'sos',lat:37,lng:-119,accuracy:25,fixAt:iso(t.now-90000)});
    assert.equal(r.fixAt,t.now-90000);assert.equal(r.accuracy,25);
    assert.deepEqual([sig(s).at(-1).fixAt,sig(s).at(-1).accuracy],[t.now-90000,25]);
    assert.equal(lg.get(B,id).sos[0].fixAt,t.now-90000);
    t.tick(10000);assert.equal(lg.command(A,id,{type:'sos',lat:37,lng:-119,fixAt:t.now+5000}).fixAt,t.now,'small clock skew counts as now');
    t.tick(10000);assert.equal(lg.command(A,id,{type:'sos',lat:37,lng:-119,fixAt:t.now-10*60000}).fixAt,t.now-10*60000);
  }finally{lg.close();}
});

test('regroup: lead only in lead mode, anyone in anyone mode; validation; plain-text note; replace, clear, expire',()=>{
  const t=bus();const {lg,id}=t;
  try{
    const sa=t.listen(A),sb=t.listen(B);
    assert.throws(()=>lg.command(A,id,{type:'regroup',lat:37,lng:-119}),status(403));
    assert.throws(()=>lg.command(C,id,{type:'regroup',lat:37,lng:-119}),status(404),'not in the group');
    for(const bad of [{lat:91,lng:0},{lat:0,lng:181},{lat:'37',lng:0},{lng:0},{lat:NaN,lng:0},{lat:1,lng:1,extra:1},{lat:1,lng:1,note:5},
      {lat:1,lng:1,note:'x'.repeat(81)},{lat:1,lng:1,note:'line\nbreak'},{lat:1,lng:1,note:'bell\u0007'},{lat:1,lng:1,note:'gpj.‮exe'}])
      assert.throws(()=>lg.command(LEAD,id,{type:'regroup',...bad}),status(undefined),JSON.stringify(bad));
    assert.equal(sig(sa).length,0,'nothing sent for a refused regroup');
    const html='<img src=x onerror=alert(1)> Meet at the <b>saddle</b>';
    const r=lg.command(LEAD,id,{type:'regroup',lat:37.5,lng:-119.5,note:'  '+html+'  ',commandId:'rg-1'});
    assert.equal(r.duplicate,false);assert.equal(r.seq,1);assert.equal(r.priority,'normal');assert.equal(r.note,html,'kept verbatim as plain text, trimmed');
    assert.deepEqual(sig(sa)[0],{seq:1,type:'regroup',priority:'normal',at:t.now,by:LEAD,byName:LEAD,id:r.id,lat:37.5,lng:-119.5,note:html,expires:t.now+2*3600000});
    assert.deepEqual(sig(sb)[0],sig(sa)[0],'every member hears it');
    assert.deepEqual(bare(lg.command(LEAD,id,{type:'regroup',lat:1,lng:1,commandId:'rg-1'})),{seq:1,type:'regroup',duplicate:true,id:r.id,active:true,signalSeq:1},'a retried id is not sent again');
    assert.equal(sig(sa).length,1);
    assert.throws(()=>lg.command(LEAD,id,{type:'regroup',lat:37.6,lng:-119.6}),status(429),'one per 2 s');
    t.tick(2000);lg.command(LEAD,id,{type:'regroup',lat:37.6,lng:-119.6,note:'é'.repeat(80)});
    const snap=lg.get(B,id);assert.equal(snap.regroup.lat,37.6);assert.equal(snap.regroup.seq,2);assert.equal(snap.regroup.byName,LEAD);assert.equal(snap.signalSeq,2);
    t.tick(2000);assert.equal(lg.command(LEAD,id,{type:'regroup-clear',id:rgOf(lg,id)}).type,'regroup-clear');assert.equal(lg.get(B,id).regroup,null);
    t.tick(2000);assert.deepEqual(bare(lg.command(LEAD,id,{type:'regroup-clear',id:NOID})),{seq:3,type:'regroup-clear',duplicate:true,id:NOID,active:false,signalSeq:3},'nothing to clear');
    lg.setControl(LEAD,id,'anyone');
    assert.equal(lg.command(A,id,{type:'regroup',lat:37,lng:-119}).by,A,'anyone mode: any member');
    const expiring=rgOf(lg,id);t.tick(2*3600000-1);assert.equal(lg.get(B,id).regroup.by,A);
    t.tick(1);assert.equal(lg.get(B,id).regroup,null,'gone after 2 h');lg.sweep();
    assert.equal(lg.command(A,id,{type:'regroup-clear',id:expiring}).duplicate,true,'an expired point needs no clearing');
  }finally{lg.close();}
});

test('turnaround: lead only (any control mode), ISO in the next 24 h, broadcast as group, kept across a restart',()=>{
  const t=bus({control:'anyone'});const {lg,db,id,opts}=t;let lg2;
  try{
    const s=t.listen(A),iso=ms=>new Date(ms).toISOString();
    assert.throws(()=>lg.command(A,id,{type:'turnaround',at:iso(t.now+3600000)}),status(403));
    for(const at of [iso(t.now-1000),iso(t.now),iso(t.now+24*3600000+1000),'2026-11-23T14:00','tomorrow',12345,'',{}])
      assert.throws(()=>lg.command(LEAD,id,{type:'turnaround',at}),status(undefined),String(at));
    assert.throws(()=>lg.command(LEAD,id,{type:'turnaround'}),status(undefined),'at is required (null clears)');
    const at=t.now+3*3600000,r=lg.command(LEAD,id,{type:'turnaround',at:iso(at)});
    assert.equal(r.duplicate,false);assert.deepEqual(r.group.turnaround,{at,by:LEAD,setAt:t.now,byName:LEAD});
    const groups=()=>events(s).filter(e=>e.event==='group');
    assert.equal(groups().at(-1).data.turnaround.at,at);const n=groups().length;
    t.tick(2000);assert.equal(lg.command(LEAD,id,{type:'turnaround',at:iso(at).replace('Z','+00:00')}).duplicate,true,'same time: no-op');
    assert.equal(groups().length,n,'a no-op is not broadcast');
    assert.equal(lg.command(LEAD,id,{type:'turnaround',at:iso(at+60000)}).duplicate,false);
    assert.throws(()=>lg.command(LEAD,id,{type:'turnaround',at:iso(at+120000)}),status(429),'one change per 2 s');
    lg.close();lg2=new LiveGroups(db,opts);
    assert.equal(lg2.get(A,id).turnaround.at,at+60000,'a setting, not a location: kept across a restart');
    t.tick(2000);assert.equal(lg2.command(LEAD,id,{type:'turnaround',at:null}).group.turnaround,null);
  }finally{lg.close();lg2?.close();}
});

test('sweep: lead only, a member or null for auto, threshold 50-5000 m; a departing sweep goes back to auto',()=>{
  const t=bus({control:'anyone'});const {lg,db,id,opts}=t;let lg2;
  try{
    assert.deepEqual(lg.get(A,id).sweep,{login:null,threshold:500},'auto, 500 m by default');
    assert.throws(()=>lg.command(A,id,{type:'sweep',login:A}),status(403));
    for(const bad of [{},{login:C},{login:OUTSIDER},{login:5},{threshold:49},{threshold:5001},{threshold:'500'},{threshold:Infinity},{login:A,extra:1}])
      assert.throws(()=>lg.command(LEAD,id,{type:'sweep',...bad}),status(undefined),JSON.stringify(bad));
    const s=t.listen(B);
    assert.deepEqual(lg.command(LEAD,id,{type:'sweep',login:B,threshold:250}).group.sweep,{login:B,threshold:250});
    assert.deepEqual(events(s).filter(e=>e.event==='group').at(-1).data.sweep,{login:B,threshold:250});
    lg.close();lg2=new LiveGroups(db,opts);assert.deepEqual(lg2.get(A,id).sweep,{login:B,threshold:250},'kept across a restart');
    lg2.leave(B,id);assert.deepEqual(lg2.get(A,id).sweep,{login:null,threshold:250});
    t.tick(2000);lg2.command(LEAD,id,{type:'sweep',login:A});lg2.remove(LEAD,id,A);assert.equal(lg2.get(LEAD,id).sweep.login,null);
  }finally{lg.close();lg2?.close();}
});

test('SOS: any member in any mode, priority sos, its own 10 s limit, never vitals, memory only',()=>{
  const t=bus();const {lg,db,id}=t;
  try{
    lg.setVitals(A,id,true);lg.position(A,id,{lat:37,lng:-119,vitals:{heartRate:150}});
    const sl=t.listen(LEAD),sb=t.listen(B);
    lg.setControl(LEAD,id,'anyone');lg.command(A,id,{type:'start'});// the 2 s command slot is used...
    const r=lg.command(A,id,{type:'sos',lat:37.1,lng:-119.1,accuracy:12,commandId:'sos-1'});// ...but SOS has its own
    assert.equal(r.priority,'sos');assert.equal(r.duplicate,false);
    assert.match(r.id,/^[0-9a-f]{32}$/);const ev={seq:1,type:'sos',priority:'sos',at:t.now,by:A,byName:A,id:r.id,login:A,lat:37.1,lng:-119.1,accuracy:12,fixAt:null};
    assert.deepEqual(sig(sl)[0],ev);assert.deepEqual(sig(sb)[0],ev,'to every member at once');
    assert.ok(!JSON.stringify(sig(sl)).includes('heartRate'),'never vitals');
    assert.deepEqual(bare(lg.command(A,id,{type:'sos',lat:1,lng:1,commandId:'sos-1'})),{seq:1,type:'sos',duplicate:true,id:r.id,active:true,lat:37.1,lng:-119.1,fixAt:null,signalSeq:1},'the receipt names the stored incident');
    t.tick(9999);assert.throws(()=>lg.command(A,id,{type:'sos',lat:37.2,lng:-119.2}),status(429));
    assert.equal(lg.command(B,id,{type:'sos',lat:37.3,lng:-119.3}).seq,2,'the limit is per member');
    t.tick(1);const again=lg.command(A,id,{type:'sos',lat:37.2,lng:-119.2});assert.equal(again.accuracy,null);
    const snap=lg.get(LEAD,id);assert.deepEqual(snap.sos.map(s=>[s.login,s.lat,s.seq]),[[B,37.3,2],[A,37.2,3]],'one per member, latest replaces');
    assert.ok(!snap.sos.some(s=>'vitals' in s));
    const bads=[{lat:91,lng:0},{lat:0,lng:-181},{lng:0},{lat:1,lng:1,accuracy:-1},{lat:1,lng:1,accuracy:'5'},{lat:1,lng:1,vitals:{heartRate:90}},{lat:1,lng:1,note:'x'}];
    for(const bad of bads)assert.throws(()=>lg.command(C,id,{type:'sos',...bad}),status(404),'outsider: 404 before anything else');
    t.tick(10000);
    for(const bad of bads)assert.throws(()=>lg.command(A,id,{type:'sos',...bad}),status(undefined),JSON.stringify(bad));
    assert.equal(lg.command(A,id,{type:'sos',lat:37.2,lng:-119.2}).seq,4,'refused SOS do not use the 10 s slot');
    const stored=db.prepare('SELECT body FROM live_groups').get().body;assert.ok(!stored.includes('37.2')&&!stored.includes('"sos"'),'never stored');
  }finally{lg.close();}
});

test('SOS clearing: the sender or the lead only; nothing to clear is a no-op; leaving or removal clears it; the end clears all',()=>{
  const t=bus();const {lg,id}=t;
  try{
    const s=t.listen(B);
    lg.command(A,id,{type:'sos',lat:37,lng:-119});lg.command(B,id,{type:'sos',lat:37,lng:-119});
    assert.throws(()=>lg.command(B,id,{type:'sos-clear',login:A,id:sosOf(lg,id,A)}),status(403),'another member cannot clear it');
    assert.throws(()=>lg.command(C,id,{type:'sos-clear',login:A,id:sosOf(lg,id,A)}),status(404));
    assert.throws(()=>lg.command(LEAD,id,{type:'sos-clear'}),status(undefined));
    const aId=sosOf(lg,id,A),cleared=lg.command(A,id,{type:'sos-clear',login:A,id:aId});assert.equal(cleared.priority,'normal');assert.equal(cleared.login,A);
    assert.deepEqual(sig(s).at(-1),{seq:3,type:'sos-clear',priority:'normal',at:t.now,by:A,byName:A,login:A,id:aId,cleared:1});
    assert.deepEqual(bare(lg.command(LEAD,id,{type:'sos-clear',login:A,id:aId})),{seq:3,type:'sos-clear',duplicate:true,id:aId,active:false,signalSeq:3},'nothing to clear');
    assert.equal(lg.command(LEAD,id,{type:'sos-clear',login:B,id:sosOf(lg,id,B)}).by,LEAD,'the lead clears anyone’s');
    assert.deepEqual(lg.get(A,id).sos,[]);
    t.tick(10000);lg.command(A,id,{type:'sos',lat:37,lng:-119});lg.command(B,id,{type:'sos',lat:37,lng:-119});
    lg.leave(B,id);assert.deepEqual(lg.get(A,id).sos.map(x=>x.login),[A],'a member who leaves takes their SOS');
    lg.remove(LEAD,id,A);assert.deepEqual(lg.get(LEAD,id).sos,[],'so does a removed member');
    lg.invite(LEAD,id,A);lg.accept(A,id);t.tick(10000);lg.command(A,id,{type:'sos',lat:37,lng:-119});
    lg.command(LEAD,id,{type:'regroup',lat:37,lng:-119});
    lg.end(LEAD,id);const ended=lg.get(A,id);assert.deepEqual(ended.sos,[]);assert.equal(ended.regroup,null);
    assert.throws(()=>lg.command(A,id,{type:'sos',lat:37,lng:-119}),status(410));
  }finally{lg.close();}
});

test('every snapshot carries the server time, staleAfter 120 s and each member’s lastSeen',()=>{
  const t=bus();const {lg,id}=t;
  try{
    lg.position(A,id,{lat:37,lng:-119});t.tick(121000);lg.sweep();
    const snap=lg.get(B,id);assert.equal(snap.serverTime,t.now);assert.equal(snap.staleAfter,120000);
    const a=snap.members.find(m=>m.login===A);assert.equal(a.lastSeen,t.now-121000);assert.equal(a.stale,true);
    assert.equal(snap.members.find(m=>m.login===B).lastSeen,null);
  }finally{lg.close();}
});

test('regroup and SOS over HTTP reach members only; a removed member hears nothing more',async()=>{
  const g=await group(LEAD,[A,B]);
  const sa=stream(`${G}/${g.id}/live?client=a-tab-sig1`,A);assert.equal(await sa.ready,200);await sa.next('hello');
  const sb=stream(`${G}/${g.id}/live?client=b-tab-sig1`,B);assert.equal(await sb.ready,200);await sb.next('hello');
  assert.equal(await stream(`${G}/${g.id}/live?client=c-tab-sig1`,C).ready,404,'a server member outside the group cannot listen');
  assert.equal((await call(`${G}/${g.id}/command`,C,{body:{type:'sos',lat:37,lng:-119}})).status,404);
  assert.equal((await call(`${G}/${g.id}/command`,OUTSIDER,{body:{type:'sos',lat:37,lng:-119}})).status,401);
  assert.equal((await call(`${G}/${g.id}/command`,A,{body:{type:'regroup',lat:37,lng:-119}})).status,403);
  const note='<script>alert(1)</script>';
  assert.equal((await call(`${G}/${g.id}/command`,LEAD,{body:{type:'regroup',lat:37.5,lng:-119.5,note}})).status,200);
  assert.equal((await sa.next('signal')).note,note);assert.equal((await sb.next('signal')).note,note);
  assert.equal((await call(`${G}/${g.id}/command`,LEAD,{body:{type:'regroup',lat:37.5,lng:-119.5,note:'x'.repeat(81)}})).status,400);
  assert.equal((await call(`${G}/${g.id}/members/${encodeURIComponent(B)}`,LEAD,{method:'DELETE'})).status,200);
  assert.equal((await sb.next('gone')).reason,'access');
  assert.equal((await call(`${G}/${g.id}/command`,A,{body:{type:'sos',lat:37.1,lng:-119.1}})).status,200);
  assert.equal((await sa.next('signal')).priority,'sos');
  assert.equal((await call(`${G}/${g.id}/command`,A,{body:{type:'sos',lat:37.1,lng:-119.1}})).status,429);
  await wait(50);assert.ok(!sb.events.some(e=>e.event==='signal'&&e.data.type==='sos'),'the removed member never gets the SOS');
  assert.equal((await call(`${G}/${g.id}`,B)).status,404);
  const snap=(await call(`${G}/${g.id}`,LEAD)).body;assert.equal(snap.sos[0].login,A);assert.equal(snap.regroup.note,note);
  sa.close();await end(g.id,LEAD);
});

test('a refused invitation (too many open) leaves a removed person blocked',()=>{
  const db=new DatabaseSync(':memory:'),members=new Set([LEAD,A,...CROWD]);
  const lg=new LiveGroups(db,{isMember:l=>members.has(l),now:()=>1_000_000,sweep:1e9,heartbeat:1e9});
  try{
    const g=lg.create(LEAD,{});lg.invite(LEAD,g.id,A);lg.accept(A,g.id);lg.remove(LEAD,g.id,A);
    const t=lg.createToken(LEAD,g.id);
    assert.throws(()=>lg.joinByToken(A,t.token),e=>e.status===403);
    for(const m of CROWD)lg.invite(LEAD,g.id,m);
    assert.throws(()=>lg.invite(LEAD,g.id,A),e=>e.status===409);
    assert.throws(()=>lg.joinByToken(A,t.token),e=>e.status===403,'the block stands: no invitation was made');
    lg.uninvite(LEAD,g.id,CROWD[0]);lg.invite(LEAD,g.id,A);
    assert.equal(lg.accept(A,g.id).members.length,2,'a real invitation lifts it');
  }finally{lg.close();}
});
