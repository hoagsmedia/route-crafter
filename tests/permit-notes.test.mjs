import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openPlanner} from './support/planner.mjs';

test('owner-only permit notes survive route saves, stay outside shares and grants, and disappear with their route',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'permit-notes-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const owner='owner@example.com',friend='friend@example.com';
  Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'tailscale',SOCKET_PATH:join(dir,'http.sock'),PROXY_PORT:'',OWNER_LOGIN:owner,TAILSCALE_ALLOWED_LOGINS:[owner,friend].join(',')});
  const request=await openPlanner(),call=async(path,login,method,data,headers={})=>{
    const r=await request('/api/'+path,data,{...(login?{'tailscale-user-login':login}:{}),...headers},method);return {status:r.status,data:JSON.parse(r.bytes),headers:r.headers};};
  const route='routes/test',note=route+'/permit-notes/whitney-day',doc={name:'Route',points:[{lat:36,lng:-118},{lat:36.01,lng:-118}]};
  const write=(path,data,login=owner)=>call(path,login,'PUT',data),read=(path,login=owner)=>call(path,login,'GET');
  const value={status:'Applied',confirmation:'CONF-00123',version:0};
  assert.equal((await write(note,value)).status,404);assert.equal((await write(route,{...doc,entryDate:'2026-02-30'})).status,400);
  assert.equal((await write(route,{...doc,permitEntry:{id:'1'}})).status,400);
  assert.equal((await write(route,{...doc,permitEntry:'34',entryDate:'2026-06-30'})).data.permitEntry,'34');
  for(const invalid of [{status:'booked'},{confirmation:123},{confirmation:'a'.repeat(121)},{confirmation:'a\nb'},{version:-1},{owner:friend}])
    assert.equal((await write(note,{...value,...invalid})).status,400);
  for(const [version,status] of ['Applied','Claimed','Printed'].entries())assert.equal((await write(note,{...value,version,status})).status,200);
  assert.equal((await write(note,value)).status,409);
  assert.equal((await write(route,{...doc,name:'Renamed',confirmation:value.confirmation,permitNotes:value})).status,200);
  const saved=await read(note);assert.equal(saved.data.confirmation,value.confirmation);assert.equal(saved.data.status,'Printed');assert.equal(saved.headers['Cache-Control'],'no-store');
  const scope={kind:'routes',id:'test'};
  const share=(await call('shares',owner,'POST',{scope})).data,grant=(await call('grants',owner,'POST',{scope,grantee:friend,level:'edit'})).data;
  for(const res of [await read('routes'),await read(route),await call('shared',null,'GET',null,{authorization:'Bearer '+share.token}),await read('shared-with-me',friend),await read('collab/'+grant.id,friend)]){
    assert.equal(res.status,200);assert.ok(!JSON.stringify(res.data).includes(value.confirmation));}
  assert.equal((await call(note,null,'GET',null,{authorization:'Bearer '+share.token})).status,401);
  assert.equal((await read(note,friend)).status,404);assert.equal((await write(note,value,friend)).status,404);
  await write(route,doc,friend);assert.equal((await read(note,friend)).data.confirmation,'');
  await call(route,owner,'DELETE');await write(route,doc);assert.equal((await read(note)).data.version,0);
});
