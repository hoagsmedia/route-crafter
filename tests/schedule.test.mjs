import test from 'node:test';
import assert from 'node:assert/strict';
import tzlookup from '@photostructure/tz-lookup';
import {routeSchedule,localMinute,localInstants} from '../public/schedule.js';
import {validateDocument} from '../lib/geo.mjs';
import {waypointWeather} from '../lib/elevation-weather.mjs';
import {mergeRoute} from '../public/route-merge.js';
import {distance} from '../public/geo.js';
import {profileEffort,walkingSpeed,defaultPace} from '../public/pace.js';

globalThis.tzlookup=tzlookup;
const zone='America/Los_Angeles',startTime='2026-11-01T08:30:00.000Z',targetTime='2026-11-01T10:30:00.000Z';
const a={lat:36.57,lng:-118.25,altitude:3000},b={...a,lng:-118.27,altitude:3100},c={...a,lng:-118.29,altitude:3200};
const legMs=(a,b)=>{const m=distance([a,b]);return m*3600/walkingSpeed((b.altitude-a.altitude)/m,(a.altitude+b.altitude)/2)*defaultPace.breakFactor;};
const pin=(point,id)=>({...point,name:id,id});
const route={name:'Whitney',points:[a,b,c],checkpoints:[pin(b,'lake')],startTime};

test('route zone handles gaps, both sides of a fold, midnight and fractional offsets',()=>{
  assert.equal(routeSchedule(route).zone,zone);
  assert.deepEqual(localInstants('2026-03-08T02:30',zone),[]);
  assert.deepEqual(localInstants('2026-11-01T01:30',zone),[startTime,'2026-11-01T09:30:00.000Z']);
  for(const [wall,z,instant] of [['2026-03-08T03:00',zone,'2026-03-08T10:00:00.000Z'],['2026-02-01T00:05','Asia/Kathmandu','2026-01-31T18:20:00.000Z']]){
    assert.equal(localMinute(instant,z),wall);assert.deepEqual(localInstants(wall,z),[instant]);
  }
});

test('estimates use distance along the route and climb, with elapsed time across DST',()=>{
  const mid={lat:a.lat,lng:(b.lng+c.lng)/2},s=routeSchedule({...route,checkpoints:[pin(mid,'ledge'),pin(b,'lake')]});
  const ms=stop=>Date.parse(stop.time)-Date.parse(startTime);
  assert.ok(Math.abs(ms(s.waypoints[0])-(legMs(a,b)+legMs(b,c)/2))<2);
  assert.deepEqual(s.steps.map(p=>p.label),['Start','lake','ledge','Finish']);
  assert.equal(ms(s.steps.at(-1)),Math.round(legMs(a,b)+legMs(b,c)));
  assert.equal(routeSchedule({...route,startTime:null}).steps.length,0);
});

test('targets anchor estimates, stay on their pins after reversal, and vanish on removal',()=>{
  const summit={...pin(c,'summit'),targetTime};
  const planned={...route,checkpoints:[summit,...route.checkpoints]};
  const s=routeSchedule(planned);
  const share=Math.round(legMs(a,b))/Math.round(legMs(a,b)+legMs(b,c));
  assert.equal(Date.parse(s.waypoints[1].time),Math.round(Date.parse(startTime)+share*(Date.parse(targetTime)-Date.parse(startTime))));
  assert.equal(s.steps.at(-1).time,targetTime);
  const back=routeSchedule({...planned,points:[a,b,c,b,a],outAndBack:true});
  assert.equal(back.waypoints[0].time,targetTime);assert.ok(back.waypoints[1].time>startTime&&back.waypoints[1].time<targetTime);
  assert.match(back.steps.at(-2).label,/Turnaround/);
  assert.ok(Date.parse(back.steps.at(-1).time)>Date.parse(targetTime));
  const reversed=routeSchedule({...planned,points:[c,b,a]});
  assert.equal(reversed.waypoints[0].time,targetTime);assert.ok(reversed.waypoints[1].time>targetTime);
  const removed=routeSchedule({...planned,checkpoints:[]});assert.equal(removed.steps.length,2);
  assert.equal(routeSchedule({...planned,startTime:null}).steps[0].time,
    new Date(Date.parse(targetTime)-Math.round(legMs(a,b)+legMs(b,c))).toISOString());
});

test('validation canonicalizes route targets and excludes all planning times from recordings',()=>{
  const cp={...pin(c,'summit'),targetTime:'2026-11-01T02:30:00-08:00'};
  const doc={...route,checkpoints:[cp]};
  assert.equal(validateDocument(doc).checkpoints[0].targetTime,targetTime);
  for(const time of ['2026-02-30T04:00Z','2026-03-08T01:30',123,''])assert.throws(()=>validateDocument({...doc,checkpoints:[{...cp,targetTime:time}]}),/target time/);
  const activity=validateDocument({...doc,startedAt:startTime,endedAt:targetTime},true);
  assert.equal(activity.startTime,undefined);assert.equal(activity.checkpoints[0].targetTime,undefined);assert.equal(activity.points[0].time,undefined);
});

test('merging a waypoint target or its removal with a concurrent rename preserves both edits',()=>{
  for(const [before,after] of [[null,targetTime],[targetTime,null]]){
    const base={...route,checkpoints:[{...route.checkpoints[0],...(before?{targetTime:before}:{})}]};
    const mine={...route,checkpoints:[{...route.checkpoints[0],...(after?{targetTime:after}:{})}]};
    const theirs={...base,checkpoints:[{...base.checkpoints[0],name:'Trail Camp'}]};
    for(const [l,r] of [[mine,theirs],[theirs,mine]]){
      const {doc,overlaps}=mergeRoute(base,l,r);assert.equal(overlaps,0);
      assert.equal(doc.checkpoints[0].name,'Trail Camp');assert.equal(doc.checkpoints[0].targetTime,after??undefined);
    }
  }
});

test('waypoint batches sample terrain at each location and keep per-point times and failures separate',async()=>{
  const seen=[],get=async(lat,lng,z,time,n)=>{
    seen.push([lat,lng,z,time,n]);if(lng===b.lng)throw Error();
    return {elevationMeters:3010,periods:[{temperatureF:38,source:'nws_forecast'}]};
  };
  const {forecasts}=await waypointWeather(get,{points:[{...a,time:startTime},b]});
  assert.deepEqual(seen,[[a.lat,a.lng,undefined,startTime,1],[b.lat,b.lng,undefined,undefined,1]]);
  assert.deepEqual(forecasts,[{temperatureF:38,source:'nws_forecast',elevationMeters:3010},null]);
  await assert.rejects(waypointWeather(get,{points:Array(17).fill(a)}));await assert.rejects(waypointWeather(get,{points:[a,{...b,time:'noon'}]}));
  assert.equal(seen.length,2);
});

test('a sampled high point between route vertices gets a summit tick and includes the climb',()=>{
  const points=[a,c].map(({lat,lng})=>({lat,lng})),length=distance(points),steps=[0,0.4,1];
  const profile={gain:300,samples:steps.map((k,i)=>({altitude:[2900,3200,3100][i],distance:k*length}))};
  const s=routeSchedule({...route,points,checkpoints:[]},null,profile);
  assert.deepEqual(s.steps.map(v=>v.label),['Start','Summit','Finish']);assert.equal(s.gain,300);
  assert.equal(Date.parse(s.steps[1].time)-Date.parse(startTime),Math.round(profileEffort(profile.samples).trailMs[1]));
});

test('calendar keeps civil times through DST and rounds into the next hour, day and year in the route zone',async()=>{
  const {calendarStart}=await import('../public/date-picker.js'),zone='America/Los_Angeles',at=new Date('2027-01-01T07:58Z');
  assert.equal(calendarStart('',true,zone,at).toISOString().slice(0,10),'2026-12-31');
  assert.equal(calendarStart('',false,zone,at).toISOString().slice(0,16),'2027-01-01T00:00');
  assert.equal(calendarStart('2026-03-08T02:15',false,'America/Phoenix').toISOString().slice(0,16),'2026-03-08T02:15');
  assert.equal(calendarStart('2028-02-29',true,zone).toISOString().slice(0,10),'2028-02-29');
});

test('calendar keeps focus on the chosen day and announces only marks from the month on screen',async t=>{
  const {openCalendar}=await import('../public/date-picker.js'),parts=new Map(),loads=[];
  let dialog,focused,chosen;
  class Element extends EventTarget{
    constructor(tag){super();this.tag=tag;this.attrs={};this.dataset={};this.children=[];const names=this.names=new Set();this.classList={add:c=>names.add(c),remove:c=>names.delete(c),contains:c=>names.has(c)};}
    setAttribute(k,v){this.attrs[k]=String(v);}
    getAttribute(k){return this.attrs[k];}
    replaceChildren(...items){this.children=items;}
    focus(){focused=this;}
    showModal(){}
    close(){this.dispatchEvent(new Event('close'));}
    remove(){}
    querySelectorAll(q){return q==='.cal-nav'?nav:this.children.filter(n=>n.tag==='button');}
    querySelector(q){
      if(q.endsWith('[aria-pressed=true]'))return (parts.get('.cal-grid')?.children||[]).find(n=>n.attrs['aria-pressed']==='true');
      if(q==='.cal-time input')return null;
      if(!parts.has(q))parts.set(q,new Element('div'));return parts.get(q);
    }
  }
  const nav=[new Element('button'),new Element('button')];nav[0].dataset.step='-1';nav[1].dataset.step='1';
  const prior=globalThis.document;t.after(()=>{if(prior)globalThis.document=prior;else delete globalThis.document;});
  globalThis.document={querySelector:()=>null,createElement:tag=>new Element(tag),body:{append:d=>dialog=d}};
  openCalendar({value:'2028-02-29',dateOnly:true,onDone:v=>chosen=v,marks:()=>new Promise(r=>loads.push(r))});
  assert.equal(focused.textContent,29);nav[1].onclick();assert.equal(parts.get('.cal-key').hidden,true);
  loads[0]({'2028-02-29':'full'});await new Promise(setImmediate);assert.equal(parts.get('.cal-key').hidden,true);
  assert.ok(parts.get('.cal-grid').classList.contains('loading'),'the month on screen is still loading');
  loads[1]({'2028-03-01':'open'});await new Promise(setImmediate);assert.ok(!parts.get('.cal-grid').classList.contains('loading'));
  const first=parts.get('.cal-grid').querySelectorAll('button')[0];assert.match(first.getAttribute('aria-label'),/Open$/);
  first.focus();first.onclick();assert.equal(dialog.querySelector('.cal-grid [aria-pressed=true]'),focused);
  parts.get('.cal-done').onclick();assert.equal(chosen,'2028-03-01');assert.equal(loads.length,2);
  // Entry dates: days before today are greyed and carry no mark; a marked day's count is read out and shown when chosen.
  parts.clear();const today=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles'}).format(new Date()),[y,m]=today.split('-').map(Number),last=today.slice(0,8)+new Date(Date.UTC(y,m,0)).getUTCDate();
  openCalendar({value:today,dateOnly:true,fromToday:true,note:'Live',onDone(){},marks:async()=>({[today.slice(0,8)+'01']:{state:'open',text:'8 of 8 left'},[last]:{state:'few',text:'1 of 8 left'}})});
  await new Promise(setImmediate);const cells=parts.get('.cal-grid').querySelectorAll('button'),end=cells.at(-1);
  assert.equal(cells.filter(b=>b.classList.contains('past')).length,Number(today.slice(8))-1);
  assert.equal(cells[0].dataset.mark,today.endsWith('-01')?'open':undefined,'no mark on a past day');
  assert.equal(end.dataset.mark,'few');assert.match(end.getAttribute('aria-label'),/, 1 of 8 left$/);
  assert.equal(parts.get('.cal-note').textContent,'Live');if(last!==today)assert.equal(parts.get('.cal-pick').hidden,true);
  end.onclick();assert.match(parts.get('.cal-pick').textContent,/ · 1 of 8 left$/);assert.equal(parts.get('.cal-pick').hidden,false);
});

test('hike start omits the device zone and names a remote zone in local words',async()=>{
  const {scheduleZoneLabel}=await import('../public/schedule.js');
  assert.equal(scheduleZoneLabel(null,'UTC'),'');
  assert.equal(scheduleZoneLabel('Unknown/Zone','UTC'),'');
  assert.equal(scheduleZoneLabel('America/Los_Angeles','America/Los_Angeles'),'');
  const remote=scheduleZoneLabel('America/Los_Angeles','UTC');
  assert.ok(remote.length>0);
  assert.doesNotMatch(remote,/[/_]/);
});
