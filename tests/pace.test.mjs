import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openPlanner} from './support/planner.mjs';
import {defaultPace, walkingSpeed, altitudeFactor, profileEffort} from '../public/pace.js';
import {fitPace, measure, createPaceCache} from '../lib/personal-pace.mjs';
import {geometryKey} from '../public/nav.js';
import {routeSchedule, paceProfiles} from '../public/schedule.js';

const metresPerDegree = 6371000 * Math.PI / 180;
const instant = seconds => new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString();
function track(grade, multiplier = 1, steps = 240) {
  const speed = walkingSpeed(grade, 100) * multiplier / 3.6;
  const points = Array.from({length: steps + 1}, (_, i) => ({
    lat: 0, lng: i * 10 / metresPerDegree, altitude: 100 + grade * 10 * i, time: instant(i * 10 / speed)
  }));
  return {name: 'Recorded hike', points, startedAt: points[0].time, endedAt: points.at(-1).time};
}

// The endpoints differ by 1,871 m. A 19 m dip on the way up makes
// the outbound climb 1,890 m, with the same descent on the return.
function whitney() {
  const heights = Array.from({length: 177}, (_, i) => i <= 87 ? 2550 + i * 10 :
    i === 88 ? 3401 : 3401 + (4421 - 3401) * (i - 88) / 88);
  return [...heights, ...heights.slice(0,-1).reverse()].map((altitude,i)=>({altitude,distance:i*100}));
}

test('grade curve peaks at -5%, and altitude adds 8% moving time per kilometre above 3,000 m', () => {
  const speed = g => walkingSpeed(g, 100);
  assert.equal(walkingSpeed(-0.05),4.8);
  assert.ok(speed(-0.3) < speed(-0.05) && speed(0) < speed(-0.05) && speed(0.3) < speed(0));
  assert.equal(altitudeFactor(0), altitudeFactor(3000));
  assert.equal(walkingSpeed(0.1, 4000), walkingSpeed(0.1, 3000) / 1.08);
});

test('Whitney round trip lands in the default moving and trail time ranges', () => {
  const estimate = profileEffort(whitney());
  assert.ok(estimate.movingMinutes >= 11*60 && estimate.movingMinutes <= 13*60);
  assert.ok(estimate.trailMinutes >= 12*60 && estimate.trailMinutes <= 14*60);
  assert.equal(estimate.trailMinutes, estimate.movingMinutes * defaultPace.breakFactor);
});

test('a flat trail with ±5 m DEM jitter stays within 1% of flat time', () => {
  for (const spacing of [2,10,50]) {
    const flat = Array.from({length: 500}, (_,i) => ({distance: i*spacing, altitude: 2500}));
    const jitter = flat.map((p,i)=>({...p,altitude:p.altitude+(i%2 ? 5 : -5)}));
    const clean = profileEffort(flat).movingMinutes;
    let seed=42;
    const random=flat.map(p=>{
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      return {...p,altitude:p.altitude+10*seed/2**32-5};
    });
    for(const noisy of [jitter,random])assert.ok(Math.abs(profileEffort(noisy).movingMinutes / clean - 1) < 0.01);
  }
});

test('slow climbers learn only the uphill adjustment, with a prior for sparse bins and individual hikes', () => {
  const slow = track(0.1, 0.65), tiny = fitPace([track(0.1, 0.65, 3)]);
  assert.ok(tiny.factors.uphill > 0.99);
  assert.ok(fitPace([slow]).factors.uphill >= 0.9);
  const pace = fitPace(Array(8).fill(slow));
  assert.equal(pace.hikes, 8);
  assert.ok(pace.factors.uphill < 0.8 && pace.factors.uphill > 0.65);
  assert.equal(pace.factors.downhill, 1); assert.equal(pace.factors.flat, 1);
  assert.ok(profileEffort(whitney(), 35200, pace).movingMinutes > profileEffort(whitney()).movingMinutes);
});

test('stationary breaks increase trail time and a paused drive adds no elapsed or moving time', () => {
  const base = track(0), original = fitPace([base]);
  const stopAt = 80, pauseAt = 160, stopSeconds = 180, pauseSeconds = 300;
  const points = [], later = (p,seconds) => ({...p,time:new Date(Date.parse(p.time)+seconds*1000).toISOString()});
  let from, to;
  for (const [i,p] of base.points.entries()) {
    const q = later(p, (i > stopAt ? stopSeconds : 0) + (i > pauseAt ? pauseSeconds : 0));
    points.push(q);
    if (i===stopAt) for(let dt=30;dt<=stopSeconds;dt+=30) points.push(later(q,dt));
    if (i===pauseAt) {
      from=q.time; to=later(q,pauseSeconds).time;
      points.push({...later(q,100), lng:1},later(q,pauseSeconds));
    }
  }
  const stopped = fitPace([{...base,points,endedAt:points.at(-1).time,pauses:[{from,to}]}]);
  const moving = (Date.parse(base.endedAt)-Date.parse(base.startedAt))/1000;
  assert.ok(Math.abs(stopped.breakFactor - (moving+stopSeconds)/moving) < 1e-8);
  assert.ok(Math.abs(stopped.factors.flat-original.factors.flat)<1e-8);
  assert.equal(original.breakFactor,1.05);
  assert.equal(fitPace([{...base,endedAt:instant(moving*2)}]).breakFactor,1.6);
});

test('resuming miles away after a paused drive preserves the original hike fit', () => {
  const base = track(0), cut = 120, paused = 3600000;
  const resume = p => ({...p, lng:p.lng+0.5, time:new Date(Date.parse(p.time)+paused).toISOString()});
  const points = [...base.points.slice(0,cut+1),...base.points.slice(cut).map(resume)];
  const pauses = [{from:base.points[cut].time,to:points[cut+1].time}];
  const drove = {...base,points,pauses,endedAt:points.at(-1).time};
  const before = measure(base), after = measure(drove);
  assert.equal(after.elapsed,before.elapsed);
  assert.ok(Math.abs(after.moving-before.moving)<1e-8);
  assert.ok(Math.abs(fitPace([drove]).factors.flat-fitPace([base]).factors.flat)<1e-10);
});

test('explicit sports and sustained driving are ignored, and one GPS spike preserves walking evidence', () => {
  const walk = track(0);
  const drive = {...walk,points:walk.points.map((p,i)=>({...p,time:instant(i)})),endedAt:instant(240)};
  assert.deepEqual(fitPace([{...walk,activityType:'ski'}, {...walk,sport:'bike'}, drive]),defaultPace);
  const spike = structuredClone(walk); spike.points[100].lng += 0.2;
  assert.deepEqual(fitPace([spike]),fitPace([walk]));
  const vertical=structuredClone(walk); vertical.points[100].altitude+=500;
  assert.deepEqual(fitPace([vertical]),fitPace([walk]));
  const stationary=track(0,1,3);stationary.points.forEach(p=>p.lng=0);
  assert.deepEqual(fitPace([stationary]),defaultPace);
});

test('pending terrain preserves explicit targets, then schedules uphill and downhill at personal trail pace', () => {
  const r={startTime:instant(0),points:[0,1,2].map(i=>({lat:0,lng:i*1000/metresPerDegree})), checkpoints:[]};
  const summit={...r.points[1],name:'Top'};
  const pending=routeSchedule({...r,checkpoints:[{...summit,targetTime:instant(3600)}]});
  assert.equal(pending.effort.approximate,true);
  assert.deepEqual(pending.steps.slice(0,2).map(s=>s.time),[instant(0),instant(3600)]);
  assert.deepEqual(pending.steps.map(s=>s.approximate),[false,false,true]);
  assert.equal(Date.parse(pending.steps.at(-1).time)-Date.parse(instant(3600)),Math.round(pending.effort.trailMs.at(-1))-Math.round(pending.effort.trailMs.at(-1)/2));
  const samples=[0,100,0].map((altitude,i)=>({distance:i*990,altitude}));
  const pace=fitPace(Array(8).fill(track(0.1,0.65)));
  const s=routeSchedule({...r,checkpoints:[summit]},null,{samples},pace), total=profileEffort(samples,2000,pace);
  assert.equal(Date.parse(s.waypoints[0].time)-Date.parse(r.startTime), Math.round(total.trailMs[1]));
  assert.equal(Date.parse(s.steps.at(-1).time)-Date.parse(r.startTime),Math.round(total.trailMinutes*60000));
});

test('estimate tiles clear stale text, then show the trail time alone', async t => {
  globalThis.window=new EventTarget();globalThis.document={createElement:()=>({})};
  t.after(()=>{delete globalThis.window;delete globalThis.document;});
  const {showPace}=await import('../public/units.js');
  const tile={children:['old estimate'],replaceChildren(){this.children=[];},append(...nodes){this.children.push(...nodes);}};
  const labels=()=>tile.children.map(node=>node.textContent??node);
  showPace(tile,null,defaultPace);
  assert.deepEqual(labels(),[]);
  const effort={movingMinutes:678,trailMinutes:793};
  showPace(tile,effort,defaultPace);
  assert.deepEqual(labels(),['13 h 13 min']);
  showPace(tile,{...effort,approximate:true},defaultPace);
  assert.equal(labels()[0],'≈ 13 h 13 min');
});

test('personal grade factors blend continuously on both sides of each grade band edge', () => {
  const pace = {...defaultPace, factors: {downhill: 1.5, flat: 1, uphill: 0.6}};
  const factor = grade => walkingSpeed(grade, 0, pace) / walkingSpeed(grade);
  for (const [edge, expected] of [[-0.025,1.25],[0.025,0.8]]) {
    assert.ok(Math.abs(factor(edge) - expected) < 1e-12);
    assert.ok(Math.abs(factor(edge - 1e-8) - factor(edge + 1e-8)) < 1e-6);
  }
  assert.equal(factor(0),1);
});

test('a 30-minute lunch with metre-per-second GPS drift counts as a break', () => {
  const base = track(0, 1, 500), original = measure(base), stop = 200;
  for (const spacing of [2, 10, 30]) {
    const at = Date.parse(base.points[stop].time);
    const rest = Array.from({length:1800/spacing}, (_,i) => ({...base.points[stop],
      lng:base.points[stop].lng + (i%2===0 ? spacing/metresPerDegree : 0),
      time:new Date(at+(i+1)*spacing*1000).toISOString()}));
    const resumed = base.points.slice(stop+1).map(p=>({...p,time:new Date(Date.parse(p.time)+1800000).toISOString()}));
    const hike = {...base,points:[...base.points.slice(0,stop+1),...rest,...resumed],endedAt:resumed.at(-1).time};
    const measured = measure(hike);
    assert.ok(Math.abs(measured.moving-original.moving) < 50);
    assert.ok(Math.abs(measured.elapsed-measured.moving-1800) < 50);
    assert.ok(Math.abs(fitPace([hike]).breakFactor-(original.moving+1800)/original.moving) < 0.02);
  }
});

test('bad timestamps drop their adjoining edges and only hikes with moving terrain evidence count', () => {
  const hike = track(0), clean = measure(hike);
  for (const time of [undefined,instant(-10),instant(100000)]) {
    const broken = structuredClone(hike);
    broken.points[100].time = time;
    const gap = (Date.parse(hike.points[101].time)-Date.parse(hike.points[99].time))/1000;
    assert.ok(Math.abs(measure(broken).moving - (clean.moving-gap)) < 1e-8);
  }
  const noHeights = {...hike,points:hike.points.map(({altitude,...p})=>p)};
  assert.deepEqual(fitPace([noHeights]),defaultPace);
  assert.deepEqual(fitPace([noHeights,hike]),fitPace([hike]));
});

test('missing DEM heights retain full distance and offline effort uses route altitudes and breaks', () => {
  const samples = [NaN,4000,NaN,4000,null].map((altitude,i)=>({distance:i*250,altitude}));
  const pace = {...defaultPace,breakFactor:1.3,factors:{flat:0.8,uphill:1,downhill:1}};
  const expected = 60/walkingSpeed(0,4000,pace)*pace.breakFactor;
  const effort = profileEffort(samples,1000,pace);
  assert.deepEqual([effort.distances[0],effort.distances.at(-1)],[0,1000]);
  assert.ok(Math.abs(effort.trailMinutes-expected)<1e-9);
  const points = samples.map(p=>({lat:0,lng:p.distance/metresPerDegree,altitude:p.altitude}));
  const route = {points,startTime:instant(0),checkpoints:[{...points[2],name:'Lunch'}]};
  for (const profile of [undefined,{samples:samples.map(p=>({...p,altitude:null}))}]) {
    const s = routeSchedule(route,null,profile,pace);
    assert.ok(Math.abs(s.effort.trailMinutes-expected)<1e-9);
    assert.equal(Date.parse(s.waypoints[0].time)-Date.parse(route.startTime),Math.round(expected*30000));
    assert.ok(s.waypoints[0].approximate);
  }
});

test('an edit retains the last grade-aware ETA until success or failure, scoped to the scheduled line', () => {
  const cache = paceProfiles();
  const main = [0,1,2].map(i=>({lat:0,lng:i*1000/metresPerDegree}));
  const route = {_main:{points:main},points:[],startTime:instant(0)};
  const schedule = () => routeSchedule(route,null,cache.get(route,route._main.points));
  cache.set(geometryKey(main),{samples:[0,200,0].map((altitude,i)=>({distance:i*1000,altitude}))});
  const exact = schedule();
  route._main.points = main.map(p=>({...p,lng:p.lng*1.2}));
  const pending = schedule();
  assert.deepEqual(pending.steps.map(p=>p.time),exact.steps.map(p=>p.time));
  assert.deepEqual(pending.steps.map(p=>p.label),['Start','Summit','Finish']);
  assert.ok(pending.effort.approximate);
  assert.equal(cache.get(route,route._main.points,'alternate'),undefined);
  cache.set(geometryKey(route._main.points),null);
  const offline = schedule();
  assert.ok(offline.effort.approximate);
  assert.notEqual(offline.effort.trailMinutes,exact.effort.trailMinutes);
  cache.set(geometryKey(route._main.points),{samples:[{distance:0,altitude:100},{distance:2400,altitude:500}]});
  const refreshed = schedule();
  assert.ok(!refreshed.effort.approximate);
  assert.notEqual(refreshed.effort.trailMinutes,offline.effort.trailMinutes);
});

test('recorded route heights provide the previous grade-aware time on the first offline edit', () => {
  const points = [0,1,2].map(i=>({lat:0,lng:i/100,altitude:3000+i*100}));
  const route = {points,startTime:instant(0)}, cache = paceProfiles();
  const estimate = () => routeSchedule(route,null,cache.get(route,route.points)).effort;
  const before = estimate();
  route.points = [...points,{lat:0,lng:0.03}];
  assert.equal(estimate().trailMinutes,before.trailMinutes);
  cache.set(geometryKey(route.points),null);
  assert.ok(estimate().approximate);
  assert.notEqual(estimate().trailMinutes,before.trailMinutes);
});

test('the pace cache loads changed versions and measures only new or changed pace inputs', () => {
  const docs = new Map(), loaded = [], measured = [];
  const cached = createPaceCache(()=>docs.values(),(_,id)=>{loaded.push(id);return docs.get(id);},
    doc=>{measured.push(doc.id);return measure(doc);});
  const add = id=>docs.set(id,{...track(0),id,updated:1});
  add('a');add('b');
  const initial = cached('owner','1');
  assert.deepEqual(loaded,['a','b']);assert.deepEqual(measured,['a','b']);
  loaded.length=0;measured.length=0;
  Object.assign(docs.get('a'),{name:'Renamed',updated:2});
  assert.deepEqual(cached('owner','2'),initial);
  Object.assign(docs.get('a'),{folder:'Moved',updated:3});
  assert.deepEqual(cached('owner','3'),initial);
  assert.deepEqual(loaded,['a','a']);assert.deepEqual(measured,[]);
  Object.assign(docs.get('b'),{sport:'bike',updated:4});add('c');
  assert.deepEqual(cached('owner','4'),initial);
  assert.deepEqual(measured,['b','c']);
  docs.delete('a');
  assert.equal(cached('owner','5').hikes,1);
  assert.deepEqual(measured,['b','c']);
});

test('GET /api/pace is authenticated, read-only, owner-scoped, and invalidated by activity changes', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rc-pace-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const owner='owner@example.com',friend='friend@example.com';
  Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'tailscale',SOCKET_PATH:join(dir,'http.sock'),PROXY_PORT:'',
    OWNER_LOGIN:owner,TAILSCALE_ALLOWED_LOGINS:[owner,friend].join(',')});
  const request=await openPlanner();
  async function call(path,login,method='GET',body=null,extra={}){
    const res=await request('/api/'+path,body,{...(login?{'tailscale-user-login':login}:{}),...extra},method);
    return {status:res.status,body:JSON.parse(res.bytes)};
  }
  assert.equal((await call('pace',null)).status,401);
  assert.equal((await call('pace','uninvited@example.com')).status,401);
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
