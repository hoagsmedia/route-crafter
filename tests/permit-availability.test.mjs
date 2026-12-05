import test from 'node:test';
import assert from 'node:assert/strict';
import {PermitAvailability} from '../lib/permit-availability.mjs';

const content={payload:{divisions:{'520':{code:'JM39',name:'Cottonwood Lakes'},'512':{code:'JM34',name:'North Fork of Lone Pine Creek'}}}};
const feed={payload:{'2026-07-18':{'520':{quota_usage_by_member_daily:{total:8,remaining:3}},'512':{quota_usage_by_member_daily:{total:10,remaining:0}},'999':{quota_usage_by_member_daily:{total:5,remaining:5}}},
  '2026-07-19':{'520':{quota_usage_by_member_daily:{total:900000,remaining:900000}}}}};
function fake(){const asked=[];let fail=false;
  const fetcher=async url=>{asked.push(url);if(fail)return {ok:false,status:503,json:async()=>({error:'busy'})};
    return {ok:true,status:200,json:async()=>url.includes('/permitcontent/')?content:feed};};
  return {asked,fetcher,fail:v=>{fail=v;}};}

test('permit availability: entrances by code, days with a quota only, a whole month asked for',async()=>{
  const f=fake(),a=new PermitAvailability({fetcher:f.fetcher,now:()=>Date.parse('2026-07-01T00:00:00Z')});
  const m=await a.month('233262','2026-07');
  assert.deepEqual(m.entrances.JM39,{name:'Cottonwood Lakes',days:{'2026-07-18':{remaining:3,total:8}}},'a no-quota day (900000) is left out');
  assert.deepEqual(m.entrances.JM34.days['2026-07-18'],{remaining:0,total:10});
  assert.equal(Object.keys(m.entrances).length,2,'an entrance missing from the permit content is left out');
  assert.ok(f.asked.some(u=>u.includes('/permitinyo/233262/availabilityv2?start_date=2026-07-01&end_date=2026-07-31')));
});

test('permit availability: one request per 15 minutes; errors back off and keep the last answer',async()=>{
  let t=Date.parse('2026-07-01T00:00:00Z');const f=fake(),a=new PermitAvailability({fetcher:f.fetcher,now:()=>t});
  const first=await a.month('233262','2026-07');await a.month('233262','2026-07');
  assert.equal(f.asked.filter(u=>u.includes('availabilityv2')).length,1,'cached');
  t+=16*60000;f.fail(true);assert.deepEqual(await a.month('233262','2026-07'),first,'a failed refresh keeps the last answer');
  const asked=f.asked.length;t+=60000;await a.month('233262','2026-07');assert.equal(f.asked.length,asked,'backing off: not asked again');
  assert.equal(await new PermitAvailability({fetcher:f.fetcher}).month('233262','2026-07'),null,'nothing to fall back on: null');
});

test('permit availability: only plain permit ids and months reach Recreation.gov',async()=>{
  const f=fake(),a=new PermitAvailability({fetcher:f.fetcher});
  for(const [p,m] of [['../x','2026-07'],['233262','2026-13'],['233262','2026-7'],['','2026-07']])assert.equal(await a.month(p,m),null);
  assert.equal(f.asked.length,0);
});

test('only supported permits, real month days and consistent quotas survive a changed feed',async()=>{
  const f=fake();let entries=structuredClone(feed),names=structuredClone(content);
  const a=new PermitAvailability({fetcher:async url=>({ok:true,json:async()=>url.includes('permitcontent')?names:entries})});
  assert.equal(await new PermitAvailability({fetcher:f.fetcher}).month('123','2028-02'),null);assert.deepEqual(f.asked,[]);
  names.payload.divisions[999]={code:'__proto__',name:'Changed'};
  const day=(remaining,total)=>({'520':{quota_usage_by_member_daily:{remaining,total}},'999':{quota_usage_by_member_daily:{remaining:2,total:4}}});
  entries={payload:{'2028-02-29':day(0,4),'2028-02-30':day(1,2),'2028-03-01':day(1,2),'2028-02-01':day(-1,2),'2028-02-03':day(3,2),'2028-02-04':day(.5,2),'2028-02-05':day(0,0)}};
  const got=await a.month('233262','2028-02');assert.deepEqual(Object.keys(got.entrances),['JM39']);
  assert.deepEqual(got.entrances.JM39.days,{'2028-02-29':{remaining:0,total:4}});
  entries={payload:[{},null]};assert.equal(await a.month('233262','2028-03'),null);
});

test('parallel months share entrance metadata, keep back-off across successes and bound fresh cache entries',async()=>{
  let t=0,finish;const f=fake(),a=new PermitAvailability({now:()=>t,fetcher:url=>url.includes('end_date=2028-02-29')?new Promise(resolve=>finish=resolve):f.fetcher(url)});
  const feb=a.month('233262','2028-02');await a.month('233262','2028-03');assert.equal(f.asked.filter(u=>u.includes('permitcontent')).length,1);
  f.fail(true);await a.month('233262','2028-04');finish({ok:true,json:async()=>feed});await feb;
  const n=f.asked.length;assert.equal(await a.month('233262','2028-05'),null);assert.equal(f.asked.length,n);
  f.fail(false);t+=30*60000;
  for(let y=3000;y<3150;y++)await a.month('233262',y+'-01');
  assert.ok(a.months.size<=96);t+=15*60000;assert.ok(await a.month('233262','3200-01'));
});

test('booking links accept only numeric IDs and client watch writes are scoped to each saved version and entrance',async()=>{
  const {permitBookingUrl}=await import('../lib/recgov-links.mjs'),{syncFullWatch}=await import('../public/permits.js');
  for(const id of ['',null,'..','12/x',['233262']])assert.equal(permitBookingUrl(id),'');
  const route={id:'r',updatedAt:'v1',entryDate:'2027-02-01'},pending=[];
  const api=(path,method,data)=>new Promise((resolve,reject)=>pending.push({path,method,data,resolve,reject}));
  const sync=(r=route,code='JM39',at='now')=>syncFullWatch(api,r,'233262',code,at);
  for(const extra of [{sharedBy:'owner'},{grantId:'grant'},{entryDate:''},{updatedAt:null}])sync({...route,...extra});
  const first=sync();sync();sync(route,'JM34');assert.equal(pending.length,2);
  route.updatedAt='v2';route.entryDate='2027-02-02';sync();pending[0].reject(Error('offline'));await first;
  sync();assert.equal(pending.length,3);assert.equal(pending[2].data.updatedAt,'v2');assert.equal(pending[2].data.date,'2027-02-02');
  pending[2].reject(Error('offline'));await new Promise(setImmediate);sync();assert.equal(pending.length,4);
  assert.ok(pending.every(r=>r.path==='permit-watch'&&r.method==='PUT'));pending.forEach(r=>r.resolve());
});

test('the permit card’s week stays in the entry month from today on; a full day offers the nearest day and entrance with room',async()=>{
  const {weekAround,nearestOpen,roomNearby,dayState,syncFullWatch}=await import('../public/permits.js');
  const days=w=>w.map(d=>Number(d.slice(8)));
  assert.deepEqual(days(weekAround('2027-07-18','2026-12-02')),[15,16,17,18,19,20,21]);
  assert.deepEqual(days(weekAround('2027-07-02','2026-12-02')),[1,2,3,4,5,6,7]);
  assert.deepEqual(days(weekAround('2027-07-31','2026-12-02')),[25,26,27,28,29,30,31]);
  assert.deepEqual(days(weekAround('2027-02-27','2026-12-02')),[22,23,24,25,26,27,28]);
  assert.deepEqual(days(weekAround('2027-07-18','2027-07-17')),[17,18,19,20,21,22,23],'no past days');
  assert.deepEqual(days(weekAround('2027-07-30','2027-07-29')),[29,30,31]);
  assert.ok(weekAround('2027-07-18','2026-12-02').every(d=>d.startsWith('2027-07-')));
  assert.deepEqual(weekAround('2027-07-18','2027-07-19'),[]);assert.deepEqual(weekAround('','2027-07-19'),[]);assert.deepEqual(weekAround('2027-7-18'),[]);
  const full={remaining:0,total:8},room=n=>({remaining:n,total:8}),month={'2027-07-14':room(2),'2027-07-16':room(1),'2027-07-17':full,'2027-07-18':full,'2027-07-19':full,'2027-07-20':room(5)};
  assert.deepEqual(nearestOpen(month,'2027-07-18','2026-12-02'),{date:'2027-07-16',remaining:1,total:8},'the earlier day on a tie');
  assert.deepEqual(nearestOpen(month,'2027-07-19','2026-12-02'),{date:'2027-07-20',remaining:5,total:8});
  assert.deepEqual(nearestOpen(month,'2027-07-18','2027-07-17')?.date,'2027-07-20','never a past day');
  assert.equal(nearestOpen({'2027-07-18':full},'2027-07-18'),null);assert.equal(nearestOpen(undefined,'2027-07-18'),null);
  assert.deepEqual([full,room(1),room(2),room(3),room(8),null].map(dayState),['full','few','few','open','open',null]);
  const inyo='https://www.recreation.gov/permits/233262/registration/detailed-availability',whitney='https://www.recreation.gov/permits/445860';
  const entrances={JM39:{days:{'2027-07-18':full}},GT60:{days:{'2027-07-18':room(6)}},JM35:{days:{'2027-07-18':room(4)}},JM40:{days:{'2027-07-18':full}}};
  const choices=[{id:'a',name:'Cottonwood Lakes',code:'JM39',url:inyo},{id:'b',name:'Cottonwood Pass',code:'GT60',url:inyo},{id:'c',name:'Whitney',code:'JM35',url:whitney},
    {id:'d',name:'Full too',code:'JM40',url:inyo},{id:'e',name:'No code'},{id:'f',name:'Not counted',code:'XX1',url:inyo}];
  assert.deepEqual(roomNearby(choices,entrances,'JM39','2027-07-18','233262'),[{id:'b',name:'Cottonwood Pass',code:'GT60',remaining:6}],'same permit, another entrance, with room');
  assert.deepEqual(roomNearby(undefined,entrances,'JM39','2027-07-18','233262'),[]);assert.deepEqual(roomNearby(choices,undefined,'JM39','2027-07-18','233262'),[]);
  // The watch write answers whether an opening would reach a phone; repeats share the one answer, and a failure is "no".
  const route={id:'r',updatedAt:'v1',entryDate:'2027-07-18'};let calls=0,answer={ok:true,watching:true};
  const api=async()=>{calls++;if(!answer)throw Error('offline');return answer;};
  const first=syncFullWatch(api,route,'233262','JM39','t1');assert.equal(syncFullWatch(api,route,'233262','JM39','t1'),first);assert.equal(await first,true);assert.equal(calls,1);
  answer={ok:true};assert.equal(await syncFullWatch(api,route,'233262','JM39','t2'),false);
  answer=null;assert.equal(await syncFullWatch(api,route,'233262','JM39','t3'),false);
  assert.equal(syncFullWatch(api,{...route,sharedBy:'ana'},'233262','JM39','t1'),undefined);
});

test('disabled permit availability makes no upstream requests',async()=>{
  const f=fake(),availability=new PermitAvailability({enabled:false,fetcher:f.fetcher});
  assert.equal(await availability.month('233262','2026-07'),null);
  assert.deepEqual(f.asked,[]);
});
