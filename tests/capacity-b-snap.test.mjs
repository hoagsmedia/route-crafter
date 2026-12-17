import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openPlanner} from './support/planner.mjs';
import {merges} from '../lib/tracks.mjs';

// Lenient snapping reuses each person's merged network (map + walked tracks) and its routing graph across taps, and
// every change to what they may see (their hikes, a share, a folder) is seen on the very next snap.
const A='hiker@example.test',B='friend@example.test',C='other@example.test',many=Array.from({length:9},(_,i)=>`p${i}@example.test`);
const dir=mkdtempSync(join(tmpdir(),'rc-capacity-b-snap-'));
let request;
before(async()=>{
  Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'tailscale',SOCKET_PATH:join(dir,'http.sock'),PROXY_PORT:'',LIDAR_URLS:'',TRAILS_URL:'',
    OWNER_LOGIN:A,TAILSCALE_ALLOWED_LOGINS:[A,B,C,...many].join(','),OSM_FIXTURE:new URL('./fixtures/network.json',import.meta.url).pathname});
  request=await openPlanner();
});
after(()=>rmSync(dir,{recursive:true,force:true}));
async function call(path,login,method='GET',body=null){
  const res=await request('/api/'+path,body,{'tailscale-user-login':login},method);
  assert.equal(res.status,200,res.bytes.toString());return JSON.parse(res.bytes);
}
// A hike off the mapped trail (fixtures/network.json), heading east from its corner.
const points=Array.from({length:30},(_,i)=>({lat:37.0005+Math.sin(i/6)*.00005,lng:-118.999+i*.0001,time:new Date(1e12+i*20000).toISOString()}));
const hike={name:'Unmapped path',points,startedAt:points[0].time,endedAt:points.at(-1).time};
const start={lat:37,lng:-119},end=points.at(-1);
const snap=login=>request('/api/snap',{start,end,lenient:true},{'tailscale-user-login':login},'POST').then(r=>{assert.equal(r.status,200);return r.bytes.toString();});
const trackKeys=new Set(points.map(p=>p.lat+','+p.lng));

test('a repeated snap reuses the merged network and answers exactly as the first',async()=>{
  const mapOnly=await snap(A);assert.equal(JSON.parse(mapOnly).mapOnly,true);
  await call('activities/walk-1',A,'PUT',hike);
  const before=merges.count,first=await snap(A);assert.equal(merges.count,before+1);
  const r=JSON.parse(first);assert.equal(r.usedTracks,true);assert.equal(r.mapOnly,false);
  assert.equal(await snap(A),first,'identical answer');assert.equal(merges.count,before+1,'no second merged-network build');
  // A neighbouring tap in the same 0.02° box shares the entry.
  await request('/api/snap',{start,end:points.at(-2),lenient:true},{'tailscale-user-login':A},'POST');assert.equal(merges.count,before+1);
  // Someone with no tracks there never gets this person's merged network.
  const other=JSON.parse(await snap(C));
  assert.equal(other.mapOnly,true);assert.equal(other.usedTracks,false);assert.ok(!other.points.some(p=>trackKeys.has(p.lat+','+p.lng)),'no track points');
  assert.equal(await snap(C),mapOnly,'the same answer as before A had tracks');
});

test('saving and deleting a hike change the very next snap',async()=>{
  const used=await snap(A);
  await call('activities/walk-1',A,'DELETE');
  assert.equal(JSON.parse(await snap(A)).mapOnly,true);
  await call('activities/walk-2',A,'PUT',hike);
  assert.equal(await snap(A),used,'back to the same answer');
  // An edit (here a move into a folder) makes a new revision: the next snap rebuilds.
  const saved=await call('activities/walk-2',A);
  const n=merges.count;await call('activities/walk-2',A,'PUT',{...hike,folder:'Trips',baseUpdatedAt:saved.updatedAt});
  assert.equal(await snap(A),used);assert.equal(merges.count,n+1);
});

test('a share, a folder move, a folder rename, a decline and a revoke each change the very next snap',async()=>{
  const usedB=()=>snap(B).then(s=>JSON.parse(s).usedTracks);
  assert.equal(await usedB(),false);
  // Folder grant: walk-2 is in Trips.
  const folder=await call('grants',A,'POST',{grantee:B,scope:{folder:'Trips'}});
  assert.equal(await usedB(),true);
  // Rename the shared folder: the grant follows it, and B rebuilds from the new revision.
  let n=merges.count;await call('folders',A,'PATCH',{name:'Trips',newName:'Hikes'});
  assert.equal(await usedB(),true);assert.equal(merges.count,n+1);
  // Move the hike out of the shared folder.
  let saved=await call('activities/walk-2',A);await call('activities/walk-2',A,'PUT',{...hike,folder:'',baseUpdatedAt:saved.updatedAt});
  assert.equal(await usedB(),false);
  // …and back in.
  saved=await call('activities/walk-2',A);await call('activities/walk-2',A,'PUT',{...hike,folder:'Hikes',baseUpdatedAt:saved.updatedAt});
  assert.equal(await usedB(),true);
  await call('grants/'+folder.id,A,'DELETE');
  assert.equal(await usedB(),false,'revoked');
  // An item grant, then declined by the person it was shared with.
  const item=await call('grants',A,'POST',{grantee:B,scope:{kind:'activities',id:'walk-2'}});
  assert.equal(await usedB(),true);
  await call('shared-with-me/'+item.id,B,'DELETE');
  assert.equal(await usedB(),false,'declined');
  // A change to any grant B holds (here a route grant's level) gives a new revision: with B's own hike there, the next
  // snap builds B's merged network again.
  await call('activities/b-walk',B,'PUT',hike);
  await call('routes/r1',A,'PUT',{name:'Loop',points:[start,{lat:37.001,lng:-119}]});
  await call('grants',A,'POST',{grantee:B,scope:{kind:'routes',id:'r1'},level:'view'});
  await usedB();const n2=merges.count;assert.equal(await usedB(),true);assert.equal(merges.count,n2);
  await call('grants',A,'POST',{grantee:B,scope:{kind:'routes',id:'r1'},level:'edit'});
  assert.equal(await usedB(),true);assert.equal(merges.count,n2+1);
});

test('at most eight merged networks are kept, least recently used first',async()=>{
  for(const p of many){await call('activities/walk',p,'PUT',hike);await snap(p);}
  let n=merges.count;await snap(many[8]);assert.equal(merges.count,n,'the most recent is kept');
  await snap(many[0]);assert.equal(merges.count,n+1,'the ninth pushed out the first');
});
