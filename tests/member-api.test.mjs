import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openPlanner} from './support/planner.mjs';

import {track} from './support/pace.mjs';
import {defaultPace} from '../public/pace.js';
import {fitPace} from '../lib/personal-pace.mjs';

// One Tailscale handler for two private libraries. The tests use distinct resources.
const owner='owner@example.test',friend='friend@example.test';
const dir=mkdtempSync(join(tmpdir(),'rc-member-api-'));
let request;
before(async()=>{
  Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'tailscale',SOCKET_PATH:join(dir,'http.sock'),PROXY_PORT:'',
    OWNER_LOGIN:owner,TAILSCALE_ALLOWED_LOGINS:[owner,friend].join(',')});
  request=await openPlanner();
});
after(()=>rmSync(dir,{recursive:true,force:true}));

async function call(path,login,method='GET',body=null,extra={}){
  const res=await request('/api/'+path,body,{...(login?{'tailscale-user-login':login}:{}),...extra},method);
  return {status:res.status,body:JSON.parse(res.bytes),headers:res.headers};
}

test('only the signed-in member can read their pace and activity changes refresh it',async()=>{
  assert.equal((await call('pace',null)).status,401);
  assert.equal((await call('pace','uninvited@example.test')).status,401);
  assert.equal((await call('pace?owner='+friend,owner)).status,400);
  assert.equal((await call('pace',owner,'PUT',{})).status,405);
  assert.equal((await call('pace',owner,'GET',null,{'x-rc-account':friend})).status,409);
  assert.deepEqual((await call('pace',owner)).body,defaultPace);
  const path='activities/track', hike=track(0.10,0.65,24);
  assert.equal((await call(path,owner,'PUT',{...hike,activityType:{}})).status,400);
  const saved=await call(path,owner,'PUT',hike);
  assert.equal(saved.status,200);
  const personal=(await call('pace',owner)).body;
  assert.deepEqual(personal,fitPace([hike]));
  assert.deepEqual((await call('pace',owner)).body,personal);
  const scope={kind:'activities',id:'track'};
  assert.equal((await call('grants',owner,'POST',{scope,grantee:friend})).status,200);
  const share=await call('shares',owner,'POST',{scope});
  assert.equal((await call('pace',null,'GET',null,{authorization:'Bearer '+share.body.token})).status,401);
  assert.deepEqual((await call('pace',friend)).body,defaultPace);
  assert.equal((await call(path,owner,'PUT',{...hike,baseUpdatedAt:saved.body.updatedAt,sport:'cycling'})).status,200);
  assert.deepEqual((await call('pace',owner)).body,defaultPace);
  assert.equal((await call(path,friend,'PUT',hike)).status,200);
  assert.deepEqual((await call('pace',friend)).body,personal);
  assert.equal((await call(path,friend,'DELETE')).status,200);
  assert.deepEqual((await call('pace',friend)).body,defaultPace);
});

test('owner-only permit notes survive route saves, stay outside shares and grants, and disappear with their route',async()=>{
  const route='routes/test',note=route+'/permit-notes/whitney-day',doc={name:'Route',points:[{lat:36,lng:-118},{lat:36.01,lng:-118}]};
  const write=(path,data,login=owner)=>call(path,login,'PUT',data),read=(path,login=owner)=>call(path,login,'GET');
  const value={status:'Applied',confirmation:'CONF-00123',version:0};
  assert.equal((await write(note,value)).status,404);assert.equal((await write(route,{...doc,entryDate:'2026-02-30'})).status,400);
  assert.equal((await write(route,{...doc,permitEntry:{id:'1'}})).status,400);
  assert.equal((await write(route,{...doc,permitEntry:'34',entryDate:'2026-06-30'})).body.permitEntry,'34');
  for(const invalid of [{status:'booked'},{confirmation:123},{confirmation:'a'.repeat(121)},{confirmation:'a\nb'},{version:-1},{owner:friend}])
    assert.equal((await write(note,{...value,...invalid})).status,400);
  for(const [version,status] of ['Applied','Claimed','Printed'].entries())assert.equal((await write(note,{...value,version,status})).status,200);
  assert.equal((await write(note,value)).status,409);
  assert.equal((await write(route,{...doc,name:'Renamed',confirmation:value.confirmation,permitNotes:value})).status,200);
  const saved=await read(note);assert.equal(saved.body.confirmation,value.confirmation);assert.equal(saved.body.status,'Printed');assert.equal(saved.headers['Cache-Control'],'no-store');
  const scope={kind:'routes',id:'test'};
  const share=(await call('shares',owner,'POST',{scope})).body,grant=(await call('grants',owner,'POST',{scope,grantee:friend,level:'edit'})).body;
  for(const res of [await read('routes'),await read(route),await call('shared',null,'GET',null,{authorization:'Bearer '+share.token}),await read('shared-with-me',friend),await read('collab/'+grant.id,friend)]){
    assert.equal(res.status,200);assert.ok(!JSON.stringify(res.body).includes(value.confirmation));}
  assert.equal((await call(note,null,'GET',null,{authorization:'Bearer '+share.token})).status,401);
  assert.equal((await read(note,friend)).status,404);assert.equal((await write(note,value,friend)).status,404);
  await write(route,doc,friend);assert.equal((await read(note,friend)).body.confirmation,'');
  await call(route,owner,'DELETE');await write(route,doc);assert.equal((await read(note)).body.version,0);
});
