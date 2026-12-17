import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Wilderness} from '../lib/wilderness.mjs';
import {permitCheck} from '../lib/permits.mjs';
import {permitCalendar} from '../lib/permit-calendar.mjs';
import {permitsAccordion,deadlineICS,tripOf} from '../public/permits.js';
import {validateDocument} from '../lib/geo.mjs';

const dir=mkdtempSync(join(tmpdir(),'rc-permits-')),file=join(dir,'wilderness.geojson');
const square=(w,s,e,n)=>[[[w,s],[e,s],[e,n],[w,n],[w,s]]];
writeFileSync(file,JSON.stringify({type:'FeatureCollection',features:[
  {type:'Feature',properties:{id:'278',name:'John Muir Wilderness',agency:'FS',url:'https://wilderness.net/visit-wilderness/?ID=278'},geometry:{type:'Polygon',coordinates:square(-118.30,36.48,-118.20,36.60)}},
  // A wilderness with a hole (a private inholding): a point in the hole is outside it.
  {type:'Feature',properties:{id:'9',name:'Holey Wilderness',agency:'NPS',url:'https://wilderness.net/visit-wilderness/?ID=9'},geometry:{type:'Polygon',coordinates:[...square(-118.40,36.30,-118.35,36.35),...square(-118.38,36.32,-118.37,36.33)]}}]}));
const wilderness=new Wilderness(file);
const recgov={within:()=>({points:[{id:'520',name:'JM39',type:'Entry Point',permit:'Inyo National Forest - Wilderness Permits',url:'https://www.recreation.gov/permits/233262/registration/detailed-availability',lat:36.4537,lng:-118.1702}]})};
test.after(()=>rmSync(dir,{recursive:true,force:true}));

test('wilderness areas entered, in order, and a hole is not inside',()=>{
  assert.deepEqual(wilderness.along([{lat:36.45,lng:-118.17},{lat:36.50,lng:-118.25},{lat:36.55,lng:-118.25}]).map(a=>[a.name,a.at]),[['John Muir Wilderness',1]]);
  assert.deepEqual(wilderness.along([{lat:36.325,lng:-118.375}]),[]);
  assert.deepEqual(wilderness.along([{lat:36.31,lng:-118.39}]).map(a=>a.name),['Holey Wilderness']);
});

test('permit checks use the first wilderness, trip type and Whitney zone',()=>{
  const route=[{lat:36.4540,lng:-118.1705},{lat:36.50,lng:-118.25},{lat:36.5785,lng:-118.2923}];
  const night=permitCheck({points:route,overnight:true},{wilderness,recgov});
  assert.equal(night.entry.name,'JM39');
  assert.equal(night.items.length,1);assert.deepEqual(night.items[0].reasons.map(r=>r.title),['Mt Whitney Zone','John Muir Wilderness']);
  assert.equal(night.items[0].url,'https://www.recreation.gov/permits/233262/registration/detailed-availability');assert.equal(night.items[0].trail,'JM39');
  const day=permitCheck({points:route,overnight:false},{wilderness,recgov});
  assert.deepEqual(day.items.map(i=>i.need),['needed','check']);
  // Without a Recreation.gov entry trailhead, an overnight in a wilderness is "check", never a flat "needed".
  const none={within:()=>({points:[]})};
  assert.deepEqual(permitCheck({points:[{lat:36.50,lng:-118.25},{lat:36.51,lng:-118.25}],overnight:true},{wilderness,recgov:none}).items.map(i=>i.need),['check']);
  // A sparse straight line crossing the Whitney trail between its points, and the Mountaineer's Route: in the zone.
  const zone=pts=>permitCheck({points:pts,overnight:false},{wilderness,recgov:none}).items.some(i=>i.kind==='zone');
  assert.equal(zone([{lat:36.567,lng:-118.2535},{lat:36.581,lng:-118.2535}]),true,'a straight line across the trail between its points');
  assert.equal(zone([{lat:36.5892,lng:-118.2270},{lat:36.5820,lng:-118.2735}]),true,'Upper Boy Scout Lake, the Mountaineer’s Route');
  assert.equal(zone([{lat:36.5892,lng:-118.2270}]),false,'Whitney Portal itself is outside');
  assert.equal(zone([{lat:36.50,lng:-118.10}]),false);
  // Only wilderness entry permits count as the entry trailhead (not a lottery or a retired permit nearby).
  const others={within:()=>({points:[{id:'1',name:'Road',type:'Entry Point',permit:'Denali Road Lottery',url:'https://www.recreation.gov/permits/1',lat:36.4537,lng:-118.1702},
    {id:'2',name:'Old',type:'Trailhead',permit:'(OLD) Mt. Whitney (OLD)',url:'https://www.recreation.gov/permits/233260',lat:36.4537,lng:-118.1702}]})};
  assert.equal(permitCheck({points:route,overnight:true},{wilderness,recgov:others}).entry,null);
  assert.match(day.items[0].why,/day-use permit/);
  // Far from any wilderness or zone: nothing.
  assert.deepEqual(permitCheck({points:[{lat:40,lng:-100},{lat:40.01,lng:-100}],overnight:true},{wilderness,recgov:{within:()=>({points:[]})}}).items,[]);
});

test('only planned routes keep permit choices, and malformed permit dates and entrance ids are refused',()=>{
  const base={name:'T',points:[{lat:36.5,lng:-118.2},{lat:36.51,lng:-118.21}],checkpoints:[]};
  assert.equal(validateDocument({...base,trip:'overnight'}).trip,'overnight');
  assert.equal(validateDocument({...base,trip:'week'}).trip,undefined);
  const choices={entryDate:'2028-02-29',permitEntry:'JM39'};
  const route=validateDocument({...base,...choices});assert.equal(route.entryDate,choices.entryDate);assert.equal(route.permitEntry,choices.permitEntry);
  const track=validateDocument({...base,...choices,startedAt:'2028-02-29T09:00Z',endedAt:'2028-02-29T10:00Z'},true);
  assert.equal(track.entryDate,undefined);assert.equal(track.permitEntry,undefined);
  assert.throws(()=>validateDocument({...base,permitEntry:'not/an/id'}),/trailhead/);
  assert.throws(()=>validateDocument({...base,entryDate:'2027-02-29'}),/entry date/);
});

const portal={lat:36.5869,lng:-118.2400},summit={lat:36.5786,lng:-118.2921};
const mainTrail=[portal,{lat:36.5764,lng:-118.2483},{lat:36.5631,lng:-118.2785},summit];
const northFork=[portal,{lat:36.5843,lng:-118.2600},{lat:36.582,lng:-118.2735},summit];
const portals={within:()=>({points:[{...portal,id:'34',type:'Entry Point',name:'JM34',permit:'Inyo Wilderness',url:'https://www.recreation.gov/permits/233262/registration/detailed-availability'}]})};
test('both day approaches, classic overnight and North Fork overnight use their own permits and retain both reasons',()=>{
  const run=(points,overnight,extra)=>permitCheck({points,overnight,...extra},{wilderness,recgov:portals});
  for(const [points,overnight,id,page] of [[mainTrail,false,'whitney-day',445860],[northFork,false,'whitney-day',445860],
    [mainTrail,true,'whitney-overnight',445860],[northFork,true,'inyo-jm34',233262]]){
    const {items,entry,choices}=run(points,overnight);
    assert.equal(items.length,1);assert.equal(items[0].id,id);assert.equal(items[0].url,'https://www.recreation.gov/permits/'+page+'/registration/detailed-availability');
    assert.deepEqual(items[0].reasons.map(r=>r.title),['Mt Whitney Zone','John Muir Wilderness']);
    assert.equal(entry.code,entry.id==='inyo-jm34'?'JM34':'JM35');
    assert.equal(entry.metres,0);assert.equal(choices.length,2);
    if(id==='inyo-jm34')assert.match(items[0].trail,/North Fork of Lone Pine Creek/);
  }
  assert.equal(run(mainTrail,true,{permitEntry:'34'}).items[0].id,'inyo-jm34');
  assert.equal(run(northFork,true,{permitEntry:'whitney-overnight'}).items[0].id,'whitney-overnight');
  assert.equal(run(northFork,true,{permitEntry:'stale'}).entryMissing,true);
  assert.equal(run([portal],false).items.some(i=>i.kind==='zone'),false);
  assert.equal(tripOf({},24000),'day');assert.equal(tripOf({},24001),'overnight');assert.equal(tripOf({trip:'day'},35000),'day');
});
test('unrelated decisions stay distinct on a shared booking page and different entrances have different identities',()=>{
  const first=recgov.within().points[0],second={...first,id:'another',name:'Other entrance'};
  const sources={wilderness:{available:true,along:()=>[{id:'a',name:'First wilderness',url:first.url},{id:'b',name:'Next wilderness',url:first.url}]},recgov:{within:()=>({points:[first,second]})}};
  const check=id=>permitCheck({points:[first],overnight:true,permitEntry:id},sources).items;
  const [entry,review]=check(first.id);
  assert.equal(entry.url,review.url);assert.notEqual(entry.id,review.id);assert.deepEqual([entry.need,review.need],['check','check']);
  assert.notEqual(check(second.id)[0].id,entry.id);
});
test('published deadlines are local to entry, including DST, winter, and unpublished seasons',()=>{
  const cal=(type,date,overnight)=>permitCalendar(type,date,overnight),when=(c,label)=>c.deadlines.find(d=>d.label===label);
  const day=cal('whitney','2026-07-04',false),night=cal('whitney','2026-07-04',true),fork=cal('inyo','2026-07-04',true);
  assert.equal(day.zone,'America/Los_Angeles');assert.match(day.source,/fs\.usda\.gov/);
  assert.equal(when(day,'Lottery application due').date,'2026-03-01');
  assert.equal(when(day,'Claim award before').at,'2026-04-22T04:00:00.000Z');
  assert.equal(when(day,'Unclaimed permits released').at,'2026-04-22T14:00:00.000Z');
  assert.equal(when(day,'Print before').at,'2026-07-03T19:00:00.000Z');assert.equal(when(night,'Print before').at,'2026-07-04T17:00:00.000Z');
  assert.equal(when(fork,'Six-month quota release').at,'2026-01-04T15:00:00.000Z');assert.equal(when(fork,'Two-week quota release').at,'2026-06-20T14:00:00.000Z');
  assert.equal(when(fork,'Lottery opens'),undefined);assert.equal(when(cal('whitney','2026-01-02',false),'Winter reservations open').date,'2025-12-19');
  assert.equal(when(cal('whitney','2026-11-01',true),'Print before').at,'2026-11-01T18:00:00.000Z');
  assert.match(cal('whitney','2027-07-04',true).note,/not been verified/);assert.equal(cal('whitney','2026-02-30',true),null);
  const endOfMonth=cal('inyo','2026-08-31',true);
  assert.equal(when(endOfMonth,'Six-month quota release'),undefined);assert.match(endOfMonth.note,/no matching day/);
  const item={id:'whitney-day',permit:'Whitney day',calendar:day};
  assert.match(deadlineICS(item,when(day,'Print before'),'2026-07-04'),/DTSTART:20260703T190000Z\r\n/);
  assert.match(deadlineICS(item,when(day,'Lottery opens'),'2026-07-04'),/DTSTART;VALUE=DATE:20260201\r\n/);
});

test('a known Whitney approach does not mark another wilderness as covered',()=>{
  const unknown={name:'Other Wilderness',id:'other',agency:'FS',url:'https://example.org/rules'};
  const sources={wilderness:{available:true,along:()=>[unknown,{name:'John Muir Wilderness',agency:'FS'}]},recgov:portals};
  for(const entryDate of ['2026-02-01','2026-07-01']){
    const {items}=permitCheck({points:mainTrail,overnight:true,entryDate},sources);
    const other=items.find(i=>i.reasons.some(r=>r.title===unknown.name));
    assert.equal(other.need,'check');assert.equal(other.url,unknown.url);
    assert.equal(items.find(i=>i.id==='whitney-overnight').need,'needed');
  }
});

test('entrance picker and disclosure follow unit changes',async t=>{
  t.after(()=>{delete globalThis.window;delete globalThis.document;});
  globalThis.window=new EventTarget();
  const nodes=[];
  globalThis.document={createElement:()=>{
    const node={append(){},setAttribute(){},classList:{toggle(){}}};
    nodes.push(node);return node;
  }};
  const {setUnits}=await import('../public/units.js');
  const entry={id:'a',name:'Lake',metres:100};
  for(const [units,length] of [['metric','100 m'],['imperial','328 ft']]){
    setUnits(units);nodes.length=0;
    permitsAccordion({entry,choices:[entry]},{route:{},trip:'day',onChange(){}});
    assert.ok(nodes.some(n=>n.textContent==='Lake · '+length));
    assert.ok(nodes.some(n=>n.textContent==='Suggested entrance · Lake · '+length+' from start'));
  }
});

test('read-only permit details show one trip value and explain uncertain requirements',t=>{
  t.after(()=>delete globalThis.document);
  const nodes=[];
  globalThis.document={createElement:tag=>{
    const node={tag,append(){},setAttribute(){}};nodes.push(node);return node;
  }};
  const item={need:'check',permit:'Wilderness entry',reasons:[]};
  permitsAccordion({items:[item]},{route:{trip:'overnight'},trip:'overnight'});
  assert.ok(nodes.some(n=>n.tag==='b'&&n.textContent==='Overnight'));
  assert.ok(!nodes.some(n=>n.textContent==='Day hike'));
  assert.ok(nodes.some(n=>n.className==='permits-sum'&&n.textContent==='1 may be needed'));
  assert.ok(nodes.some(n=>n.className==='permit-need'&&n.textContent==='May be needed'));
  assert.equal(nodes.filter(n=>n.className==='permits-note').length,1);
});
