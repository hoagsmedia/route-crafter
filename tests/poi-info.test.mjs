import test from 'node:test';
import assert from 'node:assert/strict';
import {poiQuery,isSummit,facilityDemand,demandSummary,createPoiInfo} from '../lib/poi-info.mjs';

const q=(o={})=>new URLSearchParams({lat:36.5786,lng:-118.2921,name:'Water stop',kind:'spring',...o});
const day='2026-11-23',now=Date.parse(day+'T21:00Z');
const row=(date,people,nights=0,extra={})=>({date,people,nights,reservations:1,inventory_type:'PERMIT',...extra});
test('POI validation accepts world edges, refuses missing, invalid or unsafe inputs',()=>{
  assert.deepEqual(poiQuery(q({lat:-90,lng:180,name:'é'.repeat(120)})).lat,-90);
  for(const s of [new URLSearchParams('lng=0'),q({lat:' '}),q({lng:181}),q({lat:'NaN'}),q({name:'n'.repeat(121)}),
    q({kind:'<b>peak</b>'}),q({name:'<script>alert(1)</script>'})])assert.throws(()=>poiQuery(s),/^Error: Invalid point of interest\.$/);
});
test('summit recognition respects named lakes and saddles',()=>{
  for(const kind of ['peak','volcano'])assert.ok(isSummit({name:'Cone',kind}));
  for(const name of ['Mount Ritter','Mt. Whitney','Half Dome','Eagle Spire','North Needle','Round Peak','West Summit'])assert.ok(isSummit({name}));
  for(const p of [{name:'Summit Lake'},{kind:'lake',name:'Summit Lake'},{kind:'saddle',name:'South Summit'},{name:'Mountain spring'}])assert.equal(isSummit(p),false);
});

test('reservation estimates include the departure date and use the recorded length of stay',()=>{
  const score=facilityDemand({lastPulled:day,latestWithData:day,days:[row('2025-11-23',9000),row('2026-11-19',6,4),
    row('2026-11-20',10,4,{reservations:2}),row('2026-11-22',5,1,{use_type:'Day Use'}),row(day,4),row(day,400,0,{inventory_type:'Camping'}),
    row('2026-11-24',7),row('2026-11-30',1),row('2026-12-01',200)]},day);
  const {busy,popularTimes}=demandSummary([score]);
  assert.deepEqual(busy,{facilityWide:false,onTrailEstimate:10,startingToday:4,next7Days:8,asOf:day,level:'Busy'});
  assert.equal(popularTimes.months[10],25);assert.equal(popularTimes.busiestWeekday,'Friday');
});

test('fresh empty demand is Quiet, stale or absent coverage suppresses current figures',()=>{
  const summary=(days,dates)=>demandSummary([facilityDemand({days,...dates},day)]);
  assert.deepEqual(summary([],{lastPulled:day}).busy,{facilityWide:false,onTrailEstimate:0,startingToday:0,next7Days:0,asOf:day,level:'Quiet'});
  assert.equal(summary([],{latestWithData:day}).popularTimes,null);
  assert.equal(summary([],{}).busy,null);
  // The daily pull covers the day before: a day or two old is still current; older is stale.
  assert.equal(summary([row(day,20)],{lastPulled:day,latestWithData:'2026-11-22'}).busy.onTrailEstimate,20);
  const stale=summary([row(day,20)],{lastPulled:day,latestWithData:'2026-11-19'});
  assert.equal(stale.busy,null);assert.equal(stale.popularTimes.months[10],20);
});

const entry=(name,facilityId='42',lat=36.5786)=>({id:name,name,facilityId,facilityName:'Forest wilderness',type:'Overnight',lat,lng:-118.2921});
const start=(name,lat)=>({name,lat,lng:-118.2921,kind:'facility',type:'Trailhead'});
function source(entrances,points,demand,clock=()=>now){
  return createPoiInfo({clock,permits:{nearby:async()=>({entrances}),demand},recgov:{load(){},points},
    wilderness:{available:true,along:([p])=>p.lat<36.58?[{name:'John Muir Wilderness'}]:[]}});
}
test('exact point rules, matched entrance demand, nearest real starts, and facility cache across cells',async()=>{
  let time=now,reads=0;
  const gate=entry('Gate');gate.attributes=[{name:'Quota season',value:'<b>May</b>'}];
  const poi=source([gate,entry('Pass Exit'),entry('Day-use Zone'),{...entry('Gate 2'),facilityName:'Forest (OLD)'},entry('Zone','42',36.579)],
    [start('West Trailhead',36.60),start('East Trailhead',36.59),start('East Trailhead',36.59)],range=>{
      reads++;assert.equal(range.get('facility'),'42');assert.equal(range.get('from'),'2025-11-24');assert.equal(range.get('to'),'2026-11-30');
      return {days:[row(day,5,0,{park:' gate '}),row(day,2,0,{parent_location:'ZONE'}),row(day,350,0,{park:'Remote gate'})],lastPulled:day};
    },()=>time);
  const [a,b]=await Promise.all([poi(q({kind:'peak'})),poi(q({lat:36.594}))]);
  assert.equal(reads,1);assert.equal(a.summit,true);assert.equal(b.summit,false);
  assert.deepEqual(a.trailheads.map(s=>s.name),['East Trailhead','West Trailhead']);
  assert.deepEqual(a.permits.entrances.map(e=>e.name),['Gate','Zone']);assert.equal(a.permits.entrances[0].distanceKm,0);
  assert.equal(a.permits.entrances[0].popularity,5);assert.deepEqual(a.permits.entrances[0].conditions,[{name:'Quota season',value:'May'}]);
  assert.deepEqual(a.permits.wilderness,['John Muir Wilderness']);assert.deepEqual(b.permits.wilderness,[]);
  assert.match(a.permits.summary,/^Day hike: .*day-use permit required/);assert.equal(b.permits.summary,'');
  assert.equal(a.busy.onTrailEstimate,7);assert.equal(a.busy.facilityWide,false);assert.equal(a.popularTimes.months[10],7);
  for(const kind of ['camp_site','shelter','alpine_hut','wilderness_hut'])
    assert.equal((await poi(q({kind}))).permits.summary,'Overnight: wilderness permit (John Muir Wilderness)');
  time+=600001;await poi(q());assert.equal(reads,2);
});

test('unmatchable locations are facility-wide, partial or capped reads keep scored entries only',async()=>{
  const days=[row(day,8,0,{park:'Remote'})];
  const fallback=await source([entry('Gate')],[],()=>({days,lastPulled:day}))(q());
  assert.equal(fallback.busy.facilityWide,true);assert.equal(fallback.popularTimes.facilityWide,true);
  assert.equal(fallback.permits.entrances[0].popularity,undefined);
  let reads=0,time=now;
  const poi=source([entry('Gate'),entry('Hill','43')],[],q=>{
    reads++;if(q.get('facility')==='43'&&time===now)throw Object.assign(Error('busy'),{status:503});
    return {days:[row(day,5,0,{park:'Gate'})],lastPulled:day};
  },()=>time);
  const partial=await poi(q());assert.equal(partial.busy,null);assert.equal(partial.popularTimes,null);
  assert.equal(partial.permits.entrances[0].popularity,5);await poi(q());assert.equal(reads,2);
  time+=30001;assert.ok((await poi(q())).busy);assert.equal(reads,3);
  reads=0;
  const capped=await source(Array.from({length:9},(_,i)=>entry('Gate '+i,String(i))),[],()=>{reads++;return {days,lastPulled:day};})(q());
  assert.equal(reads,8);assert.equal(capped.busy,null);assert.equal(capped.popularTimes,null);
});

test('entrance-level ranking retains the nearest RIDB start even outside the top five scores',async()=>{
  const names=Array.from({length:6},(_,i)=>'Trailhead '+i);
  const starts=names.map((name,i)=>start(name,36.579+i*.001));
  const poi=source(names.map(name=>entry(name)),starts,()=>({lastPulled:day,days:names.map((park,i)=>row(day,i+1,0,{park}))}));
  const {trailheads}=await poi(q());
  assert.deepEqual(trailheads.map(t=>t.name),[names[5],names[4],names[3],names[2],names[0]]);
  assert.equal(trailheads[0].popularity,6);assert.equal(trailheads.at(-1).popularity,1);
});
