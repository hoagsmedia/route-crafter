import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openPlanner} from './support/planner.mjs';

// "Shared with me" is revalidated: unchanged, it costs a 304; any change to what it would say gives a new ETag.
const A='owner@example.test',B='friend@example.test',C='third@example.test';
const dir=mkdtempSync(join(tmpdir(),'rc-capacity-b-shared-'));
let request;
before(async()=>{
  Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'tailscale',SOCKET_PATH:join(dir,'http.sock'),PROXY_PORT:'',LIDAR_URLS:'',TRAILS_URL:'',
    OWNER_LOGIN:A,TAILSCALE_ALLOWED_LOGINS:[A,B,C].join(','),OSM_FIXTURE:new URL('./fixtures/network.json',import.meta.url).pathname});
  request=await openPlanner();
});
after(()=>rmSync(dir,{recursive:true,force:true}));
async function call(path,login,method='GET',body=null){
  const res=await request('/api/'+path,body,{'tailscale-user-login':login},method);
  assert.equal(res.status,200,res.bytes.toString());return JSON.parse(res.bytes);
}
const list=(login,etag,query='')=>request('/api/shared-with-me'+query,null,{'tailscale-user-login':login,...(etag?{'if-none-match':etag}:{})});
const route=name=>({name,points:[{lat:37,lng:-119},{lat:37.001,lng:-119}]});
// Each step must change the answer's ETag, and the old one must no longer give a 304.
async function changes(login,etag,why){const r=await list(login,etag);assert.equal(r.status,200,why);assert.notEqual(r.headers.ETag,etag,why);return r.headers.ETag;}

test('an unchanged list answers 304, and every change gives a new ETag',async()=>{
  await call('routes/r1',A,'PUT',route('Ridge'));
  const first=await list(B);assert.equal(first.status,200);assert.equal(first.headers['Cache-Control'],'private, no-cache');
  let etag=first.headers.ETag;assert.match(etag,/^"[0-9a-f]{24}"$/);
  const same=await list(B,etag);assert.equal(same.status,304);assert.equal(same.bytes.length,0,'no body');
  const grant=await call('grants',A,'POST',{grantee:B,scope:{kind:'routes',id:'r1'}});
  etag=await changes(B,etag,'a new grant');
  assert.equal((await list(B,etag)).status,304);
  // A change to the shared document.
  const saved=await call('routes/r1',A);await call('routes/r1',A,'PUT',{...route('Ridge renamed'),baseUpdatedAt:saved.updatedAt});
  etag=await changes(B,etag,'an edited shared route');
  // A grant's level.
  await call('grants',A,'POST',{grantee:B,scope:{kind:'routes',id:'r1'},level:'edit'});
  etag=await changes(B,etag,'a changed level');
  // The owner's displayed name (sharedByName).
  await call('me',A,'PUT',{name:'Trail Owner'});
  etag=await changes(B,etag,'a new sharer name');
  // The editor's displayed name (editedByName): B saves through the edit grant, then renames themself.
  const current=await call('routes/r1',A);
  const edit=await request('/api/collab/'+grant.id,{...route('Ridge by B'),baseUpdatedAt:current.updatedAt},{'tailscale-user-login':B},'PUT');
  assert.equal(edit.status,200,edit.bytes.toString());
  etag=await changes(B,etag,'an edit by B');
  assert.equal(JSON.parse((await list(B)).bytes)[0].editedBy,B);
  await call('me',B,'PUT',{name:'Friendly Editor'});
  etag=await changes(B,etag,'a new editor name');
  // A folder of hikes shared too, then revoked.
  await call('activities/h1',A,'PUT',{name:'Walk',folder:'Trips',points:route('x').points,startedAt:'2026-11-01T10:00:00Z',endedAt:'2026-11-01T11:00:00Z'});
  const folder=await call('grants',A,'POST',{grantee:B,scope:{folder:'Trips'}});
  etag=await changes(B,etag,'a shared folder');
  await call('grants/'+folder.id,A,'DELETE');
  etag=await changes(B,etag,'a revoked grant');
  await call('shared-with-me/'+grant.id,B,'DELETE');
  etag=await changes(B,etag,'a declined grant');
  assert.deepEqual(JSON.parse((await list(B)).bytes),[]);
});

test('ETags differ by person and by filter, and never give a 304 for another answer',async()=>{
  await call('routes/r2',A,'PUT',route('Lake'));
  await call('grants',A,'POST',{grantee:B,scope:{kind:'routes',id:'r2'}});
  const b=(await list(B)).headers.ETag,c=await list(C,b);
  assert.equal(c.status,200,'B’s ETag sent by C');assert.notEqual(c.headers.ETag,b);
  // Even when both answers are empty, the ETags differ.
  const none=(await list(C)).headers.ETag;assert.equal((await list(A,none)).status,200);
  const routes=await list(B,null,'?kind=routes');assert.notEqual(routes.headers.ETag,b,'a filtered list has its own ETag');
  assert.equal((await list(B,b,'?kind=routes')).status,200);assert.equal((await list(B,routes.headers.ETag,'?kind=routes')).status,304);
  assert.equal((await list(B,routes.headers.ETag)).status,200);
});
