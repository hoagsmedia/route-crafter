import {test} from 'node:test';
import assert from 'node:assert/strict';
import {gradeRuns,bandOf,BANDS,refreshSteepness,steepnessFor,setSteepness} from '../public/steepness.js';
import {distance} from '../public/geo.js';

// A straight 400 m route north; the profile has samples every 100 m.
const route=[0,1,2,3,4].map(i=>({lat:37.7+i*100/111195,lng:-119.6}));
const total=distance(route);
const profile=alts=>alts.map((altitude,i)=>({distance:total*i/(alts.length-1),altitude}));

test('grade bands use the absolute grade',()=>{
  assert.equal(bandOf(0),0);assert.equal(bandOf(4.9),0);assert.equal(bandOf(-12),2);assert.equal(bandOf(12),2);assert.equal(bandOf(45),BANDS.length-1);
});

test('runs keep the route shape and change colour where the grade changes',()=>{
  // flat, flat, 12% up, 25% down
  const runs=gradeRuns(route,profile([100,100,100,112,87]));
  assert.deepEqual(runs.map(r=>r.band),[0,2,4]);
  assert.deepEqual(runs[0].points,[route[0],route[1],route[2]],'equal bands merge');
  assert.deepEqual(runs.at(-1).points.at(-1),route.at(-1));
  for(let i=1;i<runs.length;i++)assert.deepEqual(runs[i].points[0],runs[i-1].points.at(-1),'runs join end to end');
});

test('a long straight leg is split at the sample boundaries inside it',()=>{
  const leg=[route[0],route.at(-1)];
  const runs=gradeRuns(leg,profile([100,100,100,112,87]));
  assert.deepEqual(runs.map(r=>r.band),[0,2,4]);
  assert.ok(Math.abs(distance(runs[0].points)-total/2)<0.5,'the flat run ends half way along the leg');
});

test('a missing profile yields no steep stretches',()=>{assert.deepEqual(gradeRuns(route,[]),[]);assert.deepEqual(gradeRuns([route[0]],profile([1,2])),[]);});

test('a boundary exactly at a route point colours the segment before it with its own interval',()=>{
  // Samples at 0, 100 (= route[1]) and 400 m: steep first 100 m, flat after.
  const runs=gradeRuns(route,[{distance:0,altitude:100},{distance:total/4,altitude:125},{distance:total,altitude:125}]);
  assert.deepEqual(runs.map(r=>[r.band,r.points.length]),[[4,2],[0,4]]);
});

test('redrawing a pending grade overlay shares the request, and a failed profile clears loading',async t=>{
  const prefs=new Map();
  globalThis.localStorage={getItem:key=>prefs.get(key),setItem:(key,value)=>prefs.set(key,value)};
  globalThis.window=new EventTarget();t.after(()=>{delete globalThis.localStorage;delete globalThis.window;});
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:503}));
  setSteepness(true);
  const settled=()=>new Promise(resolve=>window.addEventListener('steepnesschange',resolve,{once:true}));
  const first=settled();refreshSteepness(route);t.mock.timers.tick(800);refreshSteepness(route);t.mock.timers.tick(400);
  await first;assert.deepEqual(steepnessFor(route),[]);
  refreshSteepness(route);t.mock.timers.tick(30000);assert.equal(fetch.mock.callCount(),1);
  fetch.mock.mockImplementation(async()=>Response.json({samples:profile([10,11,12,13,14])}));
  const retry=settled();refreshSteepness(route);t.mock.timers.tick(1200);await retry;
  assert.ok(steepnessFor(route).length);assert.equal(fetch.mock.callCount(),2);
});
