import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {GroupHikes,together,thinTrack} from '../lib/group-hikes.mjs';
import {Grants} from '../lib/grants.mjs';
import {activityStats} from '../public/geo.js';
import {validateDocument} from '../lib/geo.mjs';

const A='a@example.com',B='b@example.com',C='removed@example.com',members=new Set([A,B]);
const hike=(extra={})=>validateDocument({source:'ios',elevationSource:'barometer',name:'Private hike',notes:'Private notes',folder:'Private folder',
  startedAt:'2026-11-01T10:00:00Z',endedAt:'2026-11-01T11:00:00Z',
  points:[{lat:37,lng:-119,altitude:100},{lat:37,lng:-118.99,altitude:102},{lat:37,lng:-118.98,altitude:110}],...extra},true);
function fixture(){
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE documents (owner TEXT NOT NULL,id TEXT NOT NULL,kind TEXT NOT NULL,body TEXT NOT NULL,updated TEXT NOT NULL,PRIMARY KEY(owner,id))');
  const grants=new Grants(db),group=new GroupHikes(db,grants);
  const save=(owner,id,doc=hike())=>db.prepare("INSERT INTO documents VALUES (?,?,'activities',?,'same-version') ON CONFLICT(owner,id) DO UPDATE SET body=excluded.body").run(owner,id,JSON.stringify({...doc,id}));
  save(A,'a');save(B,'b');group.setSettings(A,{groupHikes:true});group.setSettings(B,{groupHikes:true});
  return {db,group,grants,save};
}

test('matching uses 50% of the shorter duration, spatial segments, and nearby starts',()=>{
  const a=hike(),half=hike({startedAt:'2026-11-01T10:30:00Z',endedAt:'2026-11-01T11:30:00Z'});
  assert.equal(together(a,half),true);assert.equal(together(half,a),true);
  assert.equal(together(a,hike({startedAt:'2026-11-01T10:30:01Z',endedAt:'2026-11-01T11:30:01Z'})),false);
  assert.equal(together(a,hike({startedAt:a.endedAt,endedAt:a.endedAt})),false);
  assert.equal(together(a,hike({points:a.points.map(p=>({...p,lat:38}))})),false);
  assert.equal(together(a,hike({points:[...a.points].reverse()})),false,'same trail, starts more than 1 km apart');
  const short=hike({points:[a.points[0],{lat:37,lng:-118.995}]});
  assert.equal(together(short,a),true,'middle of a segment counts, not only nearby vertices');
  assert.equal(together(a,short),true);
  assert.equal(together(a,hike({startedAt:'2026-11-01T10:45:00Z',endedAt:'2026-11-01T11:15:00Z'})),true,'50% of the shorter duration, not the longer');
});

test('spatial matching: the shorter hike by distance must run along the other, so turning back early still matches',()=>{
  const line=n=>Array.from({length:n},(_,i)=>({lat:37,lng:-119+i*.01}));
  const a=hike({points:line(11)}),early=hike({points:line(5)});
  assert.equal(together(a,early),true);assert.equal(together(early,a),true);
  // Above the 300-point thinning cap the answer must not change (it did when "shorter" meant fewer points).
  const dense=h=>({...h,points:h.points.flatMap((p,i,all)=>i?Array.from({length:100},(_,k)=>({lat:all[i-1].lat+(p.lat-all[i-1].lat)*(k+1)/100,lng:all[i-1].lng+(p.lng-all[i-1].lng)*(k+1)/100})):[p])});
  assert.equal(together(dense(a),dense(early)),true);assert.equal(together(dense(early),dense(a)),true);
  const strayed=hike({points:early.points.map((p,i)=>i>=2?{...p,lat:37.01}:p)});
  assert.equal(together(a,strayed),false,'most of the shorter hike went elsewhere');
  const parallel=metres=>hike({points:a.points.map(p=>({...p,lat:p.lat+metres/(6371000*Math.PI/180)}))});
  assert.equal(together(a,parallel(149)),true);assert.equal(together(a,parallel(151)),false);
});

test('thinning is bounded and preserves ends without bridging pauses',()=>{
  const points=Array.from({length:10000},(_,i)=>({lat:37,lng:-119+i/1e6,time:new Date(Date.UTC(2026,10,1,10,0,i)).toISOString()}));
  const large={...hike(),points},thin=thinTrack(large).flat();
  assert.ok(thin.length<=300);assert.equal(thin[0],points[0]);assert.equal(thin.at(-1),points.at(-1));
  const paused=hike({points:[{lat:37,lng:-119,time:'2026-11-01T10:00:00Z'},{lat:37,lng:-118.98,time:'2026-11-01T10:50:00Z'}],pauses:[{from:'2026-11-01T10:01:00Z',to:'2026-11-01T10:49:00Z'}]});
  const middle=hike({points:[{lat:37,lng:-118.995},{lat:37,lng:-118.99}]});
  assert.equal(together(paused,middle),false,'do not match a line through the paused gap');
});

test('fixes recorded during a pause cannot match another hiker to a drive',()=>{
  const at=(minute,lat,lng)=>({lat,lng,time:new Date(Date.UTC(2026,10,1,10,minute)).toISOString()});
  const points=[at(0,37,-119),at(2,37,-118.995),at(8,37,-118.98),at(12,37,-119),at(59,37.05,-119)];
  const paused=hike({points,pauses:[{from:points[0].time,to:points[3].time}]});
  const other=hike({points:points.slice(1,3)});
  assert.equal(together(paused,other),false);assert.equal(together(other,paused),false);
});

test('stats share the profile climb dead-band, subtract pauses, and mark absent elevations',()=>{
  const a=hike({pauses:[{from:'2026-11-01T10:20:00Z',to:'2026-11-01T10:30:00Z'}]});
  assert.deepEqual(activityStats(a),{distance:a.distance,elapsedSeconds:3600,movingSeconds:3000,climb:10,startedAt:a.startedAt,endedAt:a.endedAt});
  assert.equal(activityStats(hike({points:a.points.map(({lat,lng})=>({lat,lng}))})).climb,null);
  const p=hike({points:[{lat:37,lng:-119,altitude:100,time:'2026-11-01T10:00:00Z'},{lat:37,lng:-118.999,altitude:104,time:'2026-11-01T10:10:00Z'},{lat:37,lng:-118.99,altitude:500,time:'2026-11-01T10:40:00Z'},{lat:37,lng:-118.98,altitude:506,time:'2026-11-01T11:00:00Z'}],pauses:a.pauses});
  assert.equal(activityStats(p).climb,10,'no altitude gain across a pause');
});

test('cache reuses results and invalidates on every involved library change or consent change',()=>{
  const {db,group,save}=fixture();
  try{
    const first=group.companions(A,'a',members);assert.equal(first.companions.length,1);
    const cached=group.cache.get(JSON.stringify([A,'a']));
    assert.deepEqual(group.companions(A,'a',members),first);
    assert.equal(group.cache.get(JSON.stringify([A,'a'])),cached,'matching is cached, permissions are not');
    save(B,'b',hike({points:hike().points.map(p=>({...p,lat:38}))}));
    assert.deepEqual(group.companions(A,'a',members).companions,[],'edit with identical updated timestamp invalidates');
    save(B,'b');assert.equal(group.companions(A,'a',members).companions.length,1);
    group.setSettings(B,{groupHikes:false});assert.deepEqual(group.companions(A,'a',members).companions,[]);
    group.setSettings(B,{groupHikes:true});assert.equal(group.companions(A,'a',members).companions.length,1);
    group.setSettings(A,{groupHikes:false});assert.deepEqual(group.companions(A,'a',members),{consent:false,companions:[]});
    group.setSettings(A,{groupHikes:true});save(A,'a',hike({startedAt:'2026-12-01T10:00:00Z',endedAt:'2026-12-01T11:00:00Z'}));
    assert.deepEqual(group.companions(A,'a',members).companions,[],'caller edits invalidate too');
    save(A,'a');assert.equal(group.companions(A,'a',members).companions.length,1);
    db.prepare('DELETE FROM documents WHERE owner=?').run(B);assert.deepEqual(group.companions(A,'a',members).companions,[]);
    save(B,'b');assert.equal(group.companions(A,'a',members).companions.length,1,'new activities invalidate empty results');
  }finally{db.close();}
});

test('consent defaults off; nonmembers, foreign ids and extra response fields are excluded',()=>{
  const {db,group,save}=fixture();
  try{
    assert.deepEqual(group.settings(C),{groupHikes:false});save(C,'secret');group.setSettings(C,{groupHikes:true});
    assert.deepEqual(new GroupHikes(db).settings(C),{groupHikes:true},'consent is stored in SQLite, not just memory');
    const result=group.companions(A,'a',members);
    assert.deepEqual(result.companions,[{login:B,name:'B',stats:activityStats(hike())}]);
    assert.equal(group.companions(A,'a',null).companions.length,2,'development includes all owners');
    assert.deepEqual(group.companions(A,'a',new Set([A])).companions,[],'membership changes invalidate cached matches');
    assert.throws(()=>group.companions(A,'secret',members),{status:404});
    assert.throws(()=>group.setSettings(A,{groupHikes:true,login:B}));
    save(B,'duplicate');assert.equal(group.companions(A,'a',members).companions.length,1);
    db.prepare('DELETE FROM documents WHERE owner=? AND id=?').run(A,'a');assert.throws(()=>group.companions(A,'a',members),{status:404});
  }finally{db.close();}
});

test('SQL time prefilter uses the expression index and handles timezone offsets',()=>{
  const {db,group,save}=fixture();
  try{
    save(B,'b',hike({startedAt:'2026-11-01T05:00:00-05:00',endedAt:'2026-11-01T06:00:00-05:00'}));
    assert.equal(group.companions(A,'a',members).companions.length,1);
    assert.match(db.prepare('EXPLAIN QUERY PLAN '+group.candidates.sourceSQL).all(B,hike().endedAt,hike().startedAt).map(r=>r.detail).join(' '),/documents_activity_times/);
    assert.equal(group.candidates.all(B,'2026-10-01T11:00:00Z','2026-10-01T10:00:00Z').length,0);
  }finally{db.close();}
});

test('group sharing creates only missing grants for current consenting matches, never widens a folder',()=>{
  const {db,group,grants,save}=fixture(),D='d@example.com',E='e@example.com',invited=new Set([A,B,D,E]);
  try{
    save(D,'d');save(E,'e',hike({points:hike().points.map(p=>({...p,lat:38}))}));save(C,'removed');
    group.setSettings(E,{groupHikes:true});group.setSettings(C,{groupHikes:true});
    assert.deepEqual(group.shareWithGroup(A,'a',invited,[B]),{shared:[B]});
    const first=grants.given(A);
    assert.equal(first.length,1);assert.deepEqual(first[0].scope,{kind:'activities',id:'a'});
    assert.deepEqual(grants.received(B,invited).map(d=>d.id),['a']);
    assert.deepEqual(grants.received(D,invited),[]);assert.deepEqual(grants.received(E,invited),[]);
    assert.deepEqual(group.shareWithGroup(A,'a',invited,[B]),{shared:[B]});assert.deepEqual(grants.given(A),first);
    group.setSettings(D,{groupHikes:true});
    assert.deepEqual(group.shareWithGroup(A,'a',invited,[B,D]),{shared:[B,D]});
    assert.equal(grants.given(A).length,2);assert.ok(grants.given(A).some(g=>g.id===first[0].id));
    assert.ok(grants.revoke(first[0].id,A));assert.deepEqual(grants.received(B,invited),[]);
    group.setSettings(B,{groupHikes:false});
    assert.deepEqual(group.shareWithGroup(A,'a',invited,[D]),{shared:[D]},'a cached match no longer permits a new grant');
    group.setSettings(A,{groupHikes:false});
    assert.throws(()=>group.shareWithGroup(A,'a',invited),{status:403});
    assert.throws(()=>group.shareWithGroup(A,'b',invited),{status:404},'ownership precedes consent');
    group.setSettings(A,{groupHikes:true});group.setSettings(B,{groupHikes:true});
    const folder=grants.create({grantee:B,scope:{folder:'Private folder'}},A,invited);
    group.shareWithGroup(A,'a',invited,[B,D]);
    assert.deepEqual(grants.given(A).filter(g=>g.grantee===B).map(g=>g.id),[folder.id],'folder access already covers the activity');
    assert.ok(grants.decline(folder.id,B));assert.deepEqual(grants.received(B,invited),[]);
  }finally{db.close();}
});

test('group grant creation rolls back the whole batch on failure',()=>{
  const {db,group,grants,save}=fixture(),D='d@example.com',invited=new Set([A,B,D]);
  try{
    save(D,'d');group.setSettings(D,{groupHikes:true});
    db.exec(`CREATE TRIGGER fail_group_grant BEFORE INSERT ON grants WHEN NEW.grantee='${D}' BEGIN SELECT RAISE(ABORT,'test failure'); END;`);
    assert.throws(()=>group.shareWithGroup(A,'a',invited,[B,D]),/test failure/);
    assert.deepEqual(grants.given(A),[],'the first companion grant is rolled back too');
    db.exec('DROP TRIGGER fail_group_grant');
    assert.deepEqual(group.shareWithGroup(A,'a',invited,[B,D]),{shared:[B,D]},'the transaction was closed after rollback');
  }finally{db.close();}
});

test('only a live read grant for the exact matched activity reveals shared.id; no other hike fields escape',()=>{
  const {db,group,grants,save}=fixture();
  try{
    const privateResult=group.companions(A,'a',members);
    const expected={companions:[{login:B,name:'B',stats:activityStats(hike()),shared:{id:'b'}}]};
    save(B,'unmatched',hike({startedAt:'2026-12-01T10:00:00Z',endedAt:'2026-12-01T11:00:00Z',folder:'Elsewhere'}));
    grants.create({grantee:A,scope:{kind:'activities',id:'unmatched'}},B,members);
    save(A,'b');grants.create({grantee:B,scope:{kind:'activities',id:'b'}},A,members);
    assert.deepEqual(group.companions(A,'a',members),privateResult,'wrong activity and reverse-direction grants reveal nothing');
    const direct=grants.create({grantee:A,scope:{kind:'activities',id:'b'}},B,members);
    assert.deepEqual(group.companions(A,'a',members),expected,'only identity, stats and the authorized id');
    grants.revoke(direct.id,B);assert.deepEqual(group.companions(A,'a',members),privateResult);
    const folder=grants.create({grantee:A,scope:{folder:'Private folder'}},B,members);
    assert.deepEqual(group.companions(A,'a',members),expected,'folder grants also authorize the matching activity');
    save(B,'b',hike({folder:'Elsewhere'}));assert.deepEqual(group.companions(A,'a',members),privateResult,'moving out of a granted folder removes access');
    save(B,'b');assert.deepEqual(group.companions(A,'a',members),expected);
    grants.decline(folder.id,A);assert.deepEqual(group.companions(A,'a',members),privateResult);
    grants.create({grantee:A,scope:{kind:'activities',id:'b'}},B,members);
    group.setSettings(B,{groupHikes:false});assert.deepEqual(group.companions(A,'a',members),{companions:[]});
    group.setSettings(B,{groupHikes:true});assert.deepEqual(group.companions(A,'a',new Set([A])),{companions:[]});
  }finally{db.close();}
});
