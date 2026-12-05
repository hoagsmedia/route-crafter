import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {generateKeyPairSync,createVerify} from 'node:crypto';
import {openPlanner} from './support/planner.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {preparePermitWatch,PermitWatcher} from '../lib/permit-watch.mjs';
import {Apns} from '../lib/push.mjs';

const token='a'.repeat(64);
async function setup(remaining){
  const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE documents(owner TEXT,id TEXT,kind TEXT,body TEXT,updated TEXT)');preparePermitWatch(db);
  db.prepare('INSERT INTO documents VALUES(?,?,?,?,?)').run('alex','r1','routes',JSON.stringify({entryDate:'2027-07-18'}),'v1');
  const state={remaining},pushes=[],availability={month:async()=>({checkedAt:new Date(w.now()).toISOString(),entrances:{JM39:{name:'Cottonwood Lakes',days:{'2027-07-18':{remaining:state.remaining,total:8}}}}})};
  const apns={send:async(t,env,m)=>{pushes.push({t,env,m});return state.gone?{status:410,reason:'Unregistered'}:{status:200,reason:''};}};
  const w=new PermitWatcher({db,availability,apns,now:()=>Date.parse('2027-06-01T00:00:00Z')});
  w.setToken('alex',token,'production');await w.watch('alex',{route:'r1',permit:'233262',entrance:'JM39',date:'2027-07-18',name:'Cottonwood Lakes'});
  return {db,w,state,pushes};
}

test('a full date that opens is pushed once, then again only after it has filled up again',async()=>{
  const {w,state,pushes}=await setup(0);
  await w.tick();assert.equal(pushes.length,0,'still full');
  state.remaining=2;await w.tick();assert.equal(pushes.length,1);
  assert.match(pushes[0].m.title,/JM39 Cottonwood Lakes/);assert.match(pushes[0].m.body,/2 of 8 left for Sun, Jul 18/);
  assert.equal(pushes[0].m.data.permitBooking,'https://www.recreation.gov/permits/233262/registration/detailed-availability');
  await w.tick();assert.equal(pushes.length,1,'no repeat while it stays open');
  state.remaining=0;await w.tick();state.remaining=1;await w.tick();assert.equal(pushes.length,2,'filled and opened again');
});

test('a phone Apple says is gone is forgotten; past dates stop being watched; bad input is refused',async()=>{
  const {db,w,state}=await setup(0);await w.tick();state.gone=true;state.remaining=3;await w.tick();
  assert.equal(db.prepare('SELECT count(*) n FROM push_tokens').get().n,0);
  const later=new PermitWatcher({db,availability:{month:async()=>null},apns:null,now:()=>Date.parse('2027-08-01T00:00:00Z')});await later.tick();
  assert.equal(db.prepare('SELECT count(*) n FROM permit_watches').get().n,0);
  assert.throws(()=>w.setToken('alex','not-hex','production'));assert.throws(()=>w.setToken('alex',token,'dev'));
  await assert.rejects(w.watch('alex',{route:'r1',permit:'../x',entrance:'JM39',date:'2027-07-18'}));
  await assert.rejects(w.watch('alex',{route:'r1',permit:'233262',entrance:'jm39; drop',date:'2027-07-18'}));
});

test('APNs: an ES256 provider token Apple can verify, sent with the topic to the device path',async()=>{
  const {privateKey,publicKey}=generateKeyPairSync('ec',{namedCurve:'P-256'});let request;
  const connect=()=>{const client=new EventEmitter();client.destroy=()=>{};client.request=headers=>{const req=new EventEmitter();req.setTimeout=()=>{};req.close=()=>{};
    req.end=body=>{request={headers,body:JSON.parse(body)};req.emit('response',{':status':200});req.emit('end');};return req;};return client;};
  const apns=new Apns({key:privateKey,keyId:'KEY1234567',teamId:'TEAM456789',topic:'com.example.routecrafter',now:()=>Date.parse('2027-06-01T00:00:00Z'),connect});
  const r=await apns.send(token,'production',{title:'T',body:'B',data:{route:'r1'}});
  assert.equal(r.status,200);assert.equal(request.headers[':path'],'/3/device/'+token);assert.equal(request.headers['apns-topic'],'com.example.routecrafter');
  assert.deepEqual(request.body,{aps:{alert:{title:'T',body:'B'},sound:'default'},route:'r1'});
  const [h,c,sig]=request.headers.authorization.replace('bearer ','').split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h,'base64url')),{alg:'ES256',kid:'KEY1234567'});assert.equal(JSON.parse(Buffer.from(c,'base64url')).iss,'TEAM456789');
  assert.ok(createVerify('SHA256').update(h+'.'+c).verify({key:publicKey,dsaEncoding:'ieee-p1363'},Buffer.from(sig,'base64url')));
});

test('only an owner’s saved full date is enrolled; edits, deletion and in-flight changes cancel old checks',async()=>{
  const {db,w,state,pushes}=await setup(0),date='2027-07-18',watch={route:'r1',permit:'233262',entrance:'JM39',date,updatedAt:'v1'};
  const count=()=>db.prepare('SELECT count(*) n FROM permit_watches').get().n;
  assert.equal(await w.watch('other',watch),false);w.unwatch('other','r1');assert.equal(count(),1);
  for(const change of [{date:'2027-02-30'},{entrance:'JM'+'3'.repeat(100)},{permit:'999'}])await assert.rejects(w.watch('alex',{...watch,...change}));
  const save=(doc,version)=>db.prepare('UPDATE documents SET body=?,updated=?').run(JSON.stringify(doc),version);
  save({entryDate:date,name:'Renamed'},'v2');assert.equal(count(),1);
  let release;const original=w.availability.month;w.availability.month=()=>new Promise(r=>release=r);
  state.remaining=1;const pending=w.tick();save({entryDate:date,permitEntry:'r2'},'v3');assert.equal(count(),0);
  release(await original());await pending;assert.equal(pushes.length,0);
  w.availability.month=original;await w.watch('alex',{...watch,updatedAt:'v3'});assert.equal(count(),0,'open on enrollment');
  state.remaining=0;await w.watch('alex',watch);assert.equal(count(),0,'late old version');
  await w.watch('alex',{...watch,updatedAt:'v3'});assert.equal(count(),1);
  save({},'v4');await w.watch('alex',watch);assert.equal(count(),0);
  save({entryDate:date},'v5');await w.watch('alex',{...watch,updatedAt:'v5'});
  db.exec('DELETE FROM documents');assert.equal(count(),0);
});

test('Pacific entry dates last through local midnight and overlapping ticks share delivery',async()=>{
  const {db,w,state,pushes}=await setup(0);
  w.now=()=>Date.parse('2027-07-19T06:59:59Z');state.remaining=2;
  await Promise.all([w.tick(),w.tick()]);assert.equal(pushes.length,1);
  assert.equal(db.prepare('SELECT count(*) n FROM permit_watches').get().n,1);
  w.now=()=>Date.parse('2027-07-19T07:00:00Z');await w.tick();
  assert.equal(db.prepare('SELECT count(*) n FROM permit_watches').get().n,0);
});

test('failed phones retry across checker restarts without repeating successful deliveries',async()=>{
  const {db,w,state}=await setup(0),phone='b'.repeat(64),sent=[];
  w.setToken('alex',phone,'sandbox');let fail=true;
  w.apns.send=async t=>{sent.push(t);return {status:t===phone&&fail?503:200,reason:''};};
  w.log={};state.remaining=1;
  await w.tick();assert.deepEqual(sent.sort(),[token,phone]);fail=false;
  const next=new PermitWatcher({db,availability:w.availability,apns:w.apns,now:w.now});
  await next.tick();await next.tick();assert.deepEqual(sent,[token,phone,phone]);
  state.remaining=0;await next.tick();state.remaining=3;await next.tick();assert.equal(sent.length,5);
});

test('APNs refuses invalid destinations before connecting and cleans up failed streams',async()=>{
  const {privateKey}=generateKeyPairSync('ec',{namedCurve:'P-256'}),alert={title:'Permit',body:'Open'};
  const client=new EventEmitter();let connects=0,destroys=0;
  client.destroy=()=>{destroys++;};client.request=()=>{const r=new EventEmitter();r.end=()=>r.emit('close');return r;};
  const apns=new Apns({key:privateKey,keyId:'KEY1234567',teamId:'TEAM456789',topic:'com.example.app',connect:()=>{connects++;return client;}});
  for(const [t,e,m] of [[token,'constructor',alert],[token+'a','production',alert],[token,'sandbox',{...alert,body:'x'.repeat(4097)}]])
    assert.equal((await apns.send(t,e,m)).status,0);
  assert.equal(connects,0);assert.equal((await apns.send(token,'sandbox',alert)).status,0);assert.equal(destroys,1);
  client.request=()=>{throw Error('refused');};assert.equal((await apns.send(token,'production',alert)).reason,'refused');assert.equal(destroys,2);
});

test('automatic watches belong to the owner even when an editor holds or loses a grant',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'permit-watch-route-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const dbPath=join(dir,'routes.sqlite'),owner='owner@example.com',editor='friend@example.com';
  Object.assign(process.env,{DATA_DIR:dir,PERMIT_AVAILABILITY:'on',AUTH_MODE:'tailscale',SOCKET_PATH:join(dir,'http.sock'),PROXY_PORT:'',OWNER_LOGIN:owner,TAILSCALE_ALLOWED_LOGINS:[owner,editor].join(',')});
  const date='2099-07-18',doc={name:'Peak',points:[{lat:36,lng:-118},{lat:36.1,lng:-118}],entryDate:date},rid='test';
  const watch={route:rid,date,permit:'233262',entrance:'JM39'};
  const asked=[];
  t.mock.method(globalThis,'fetch',async url=>{asked.push(url);return Response.json({payload:url.includes('permitcontent')?
    {divisions:{520:{code:'JM39',name:'Entrance'}}}:{[date]:{520:{quota_usage_by_member_daily:{remaining:0,total:1}}}}});});
  const request=await openPlanner(),call=(path,who,method,body)=>request('/api/'+path,body,who?{'tailscale-user-login':who}:{},method);
  const db=new DatabaseSync(dbPath);t.after(()=>db.close());
  const count=()=>db.prepare('SELECT count(*) n FROM permit_watches').get().n;
  await call('routes/'+rid,owner,'PUT',doc);
  const grant=JSON.parse((await call('grants',owner,'POST',{scope:{kind:'routes',id:rid},grantee:editor,level:'edit'})).bytes);
  assert.equal((await call('permit-watch',editor,'PUT',watch)).status,404);
  assert.equal((await call('permit-watch',null,'PUT',watch)).status,401);assert.equal(asked.length,0);
  assert.equal((await call('permit-watch',owner,'PUT',watch)).status,200);assert.equal(count(),1);
  await call('permit-watch?route=test',editor,'DELETE');assert.equal(count(),1);
  await call('grants/'+grant.id,owner,'DELETE');assert.equal((await call('permit-watch',editor,'PUT',watch)).status,404);assert.equal(count(),1);
  await call('routes/'+rid,owner,'PUT',{...doc,entryDate:''});assert.equal(count(),0);
});

test('a late APNs invalidation keeps a re-registered token, and removed members receive no alerts',async()=>{
  const {w,db,state}=await setup(0);let member=false,calls=0;
  w.isMember=()=>member;w.apns.send=async()=>++calls===1?{status:410,timestamp:w.now()-1000}:{status:200};state.remaining=1;
  await w.tick();assert.equal(calls,0);member=true;await w.tick();assert.equal(db.prepare('SELECT count(*) n FROM push_tokens').get().n,1);
  assert.equal((await w.tick()).length,1);await w.tick();assert.equal(calls,2);
});

test('a cached opening during a feed outage waits for fresh confirmation',async()=>{
  const {w,state,pushes}=await setup(0),month=w.availability.month;state.remaining=2;
  w.availability.month=async()=>({...await month(),checkedAt:new Date(w.now()-30*60000).toISOString()});
  await w.tick();assert.equal(pushes.length,0);w.availability.month=month;await w.tick();assert.equal(pushes.length,1);
});

test('the card’s bell: a watched full date with pushes set up and a phone registered, and nothing else',async()=>{
  const {db,w}=await setup(0),watch={route:'r1',permit:'233262',entrance:'JM39',date:'2027-07-18'};
  assert.equal(w.watching('alex',watch),true);
  assert.equal(w.watching('ana',watch),false);assert.equal(w.watching('alex',{...watch,date:'2027-07-19'}),false);assert.equal(w.watching('alex',{...watch,entrance:'JM34'}),false);
  assert.equal(w.watching('alex'),false);assert.equal(w.watching('alex',null??undefined),false);
  db.prepare('DELETE FROM push_tokens').run();assert.equal(w.watching('alex',watch),false,'no phone to reach');
  w.setToken('alex',token,'production');w.apns=null;assert.equal(w.watching('alex',watch),false,'pushes not set up');
  const open=await setup(3);assert.equal(open.w.watching('alex',watch),false,'a date with room is not watched');
});
