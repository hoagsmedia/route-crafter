import test from 'node:test';
import assert from 'node:assert/strict';
import * as geo from '../public/geo.js';
import {distance as serverDistance,validateDocument} from '../lib/geo.mjs';
import {fillHikeTerrain} from '../lib/hike-elevation.mjs';

const close=(a,b,tol,msg)=>assert.ok(Math.abs(a-b)<=tol,`${msg}: ${a} vs ${b}`);
const kx=111194.93*Math.cos(45*Math.PI/180),ky=111194.93;
const iso=s=>new Date(Date.UTC(2026,5,1,8)+s*1000).toISOString();

test('distances match haversine references on both sides of the date line',()=>{
  close(geo.distance([{lat:0,lng:0},{lat:1,lng:0}]),111194.927,0.01,'1° of latitude');
  close(geo.distance([{lat:0,lng:179.9},{lat:0,lng:-179.9}]),22238.985,0.01,'across the antimeridian');
  close(geo.distance([{lat:51.5007,lng:-0.1246},{lat:40.6892,lng:-74.0445}]),5574840,50,'London–NYC (haversine ref)');
  assert.ok(serverDistance([{lat:0,lng:179.99},{lat:0,lng:-179.99}])<2300);
  assert.equal(geo.distance([]),0);assert.equal(geo.distance([{lat:1,lng:1}]),0);assert.equal(geo.distance([{lat:1,lng:1},{lat:1,lng:1}]),0);
});
test('joining legs counts each once and returning doubles the distance',async()=>{
  const {flatten,outAndBackPath}=await import('../public/route-edit.js');
  const A={lat:45,lng:-120},B={lat:45.01,lng:-120},C={lat:45.01,lng:-119.99};
  const routing={anchors:[A,B,C],legs:[{mode:'point',points:[A,B]},{mode:'point',points:[B,C]}]};
  close(geo.distance(flatten(routing)),geo.distance([A,B])+geo.distance([B,C]),1e-6,'two legs');
  close(geo.distance(outAndBackPath(routing)),2*geo.distance(flatten(routing)),1e-6,'out & back');
});
test('track distance excludes the paused interval and all fixes inside it',()=>{
  const pts=[];for(let i=0;i<30;i++)pts.push({lat:45,lng:-120+i*10/kx,time:iso(i*10)});
  close(geo.trackDistance(pts),290,0.5,'no pause');
  close(geo.trackDistance(pts,[{from:iso(95),to:iso(195)}]),180,0.5,'pause 95–195 s');
});
// Hike: 1 km east at 1000 m; Pause; a watch keeps logging a 5 km drive north up to 1500 m; Resume; 1 km east at 1500 m.
function pausedDrive(){const pts=[];let s=0;
  for(let i=0;i<=100;i++)pts.push({lat:45,lng:-120+i*10/kx,altitude:1000,time:iso(s+=10)});const from=iso(s+1);
  for(let i=1;i<=50;i++)pts.push({lat:45+i*100/ky,lng:-120+1000/kx,altitude:1000+i*10,time:iso(s+=10)});const to=iso(s+1);
  for(let i=1;i<=100;i++)pts.push({lat:45+5000/ky,lng:-120+(1000+i*10)/kx,altitude:1500,time:iso(s+=10)});
  return {elevationSource:'barometer',points:pts,pauses:[{from,to}],startedAt:pts[0].time,endedAt:pts.at(-1).time};}
test('live and saved tracks exclude distance and climb during a paused drive',()=>{
  const item=pausedDrive(),p=geo.recordedProfile(item);
  assert.ok(Math.abs(p.samples.at(-1).distance-geo.trackDistance(item.points,item.pauses))<1);
  assert.ok(p.gain<10,`gain ${p.gain}`);
  const fixes=item.points.filter(p=>!geo.inPause(item.pauses)(Date.parse(p.time))); // the browser logs nothing while paused
  const live=new geo.WalkedTrack();
  for(const segment of geo.walkedSegments(fixes,item.pauses)){
    live.resume();for(const fix of segment)live.add(fix);
  }
  assert.equal(live.gain,0);
  assert.equal(live.gain,geo.activityStats(item).climb);
  assert.equal(live.distance,geo.trackDistance(item.points,item.pauses));
});
test('the distance display and chart agree on a four-hour track with 14,400 fixes',()=>{
  const pts=[];for(let i=0;i<14400;i++)pts.push({lat:45+(i*1.2+(i%2?1.5:-1.5))/ky,lng:-120,time:iso(i)});// 4 h, 1.5 m zigzag
  const tile=geo.trackDistance(pts),axis=geo.recordedProfile({elevationSource:"barometer",points:pts.map(p=>({...p,altitude:100}))}).samples.at(-1).distance;
  assert.ok(Math.abs(axis-tile)/tile<0.01,`axis ${axis} vs tile ${tile}`);
});
test('moving time stops at the start of an open pause',()=>{
  const s=geo.activityStats({startedAt:iso(0),endedAt:iso(3600),points:[],pauses:[{from:iso(600)}],distance:0});
  assert.equal(s.movingSeconds,600);
});

const epoch=Date.UTC(2026,5,1);
const fixTime=i=>new Date(epoch+1000*i).toISOString();
const north=6371000*Math.PI/180,east=north*Math.cos(34*Math.PI/180);
const fix=(x,y,i,speed)=>({lat:34+y/north,lng:-117+x/east,time:fixTime(i),speed,accuracy:5});
function distanceFilter(points,threshold){
  const kept=[points[0]];
  for(const point of points.slice(1))if(geo.distance([kept.at(-1),point])>=threshold)kept.push(point);
  return kept;
}
function noise(seed,sigma){
  const uniform=()=>(seed=seed*16807%2147483647)/2147483647;
  const normal=()=>Math.sqrt(-2*Math.log(uniform()))*Math.cos(2*Math.PI*uniform());
  let e=0;
  return ()=>{e=0.97*e+sigma*Math.sqrt(1-0.97**2)*normal();return e;};
}
test('distance includes switchbacks, bends and the last moving fixes before each pause',()=>{
  for(const kind of ['switchbacks','winding','pauses']){
    const xNoise=noise(62,1.5),yNoise=noise(76,1.5);
    const points=Array.from({length:901},(_,i)=>{
      const d=i*1.2,lap=Math.floor(d/42),s=d%42;
      const x=kind==='switchbacks'?(lap%2?40-Math.min(40,s):Math.min(40,s)):d;
      const y=kind==='switchbacks'?2*lap+Math.max(0,s-40):8*Math.sin(d/18);
      return fix(x+xNoise(),y+yNoise(),i,1.2);
    });
    const pauses=kind==='pauses'?[{from:fixTime(97),to:fixTime(150)},{from:fixTime(513),to:fixTime(560)}]:[];
    for(const step of [0,8,10]){
      const sampled=step?distanceFilter(points,step):points;
      const reference=geo.walkedSegments(sampled,pauses).reduce((sum,s)=>sum+geo.distance(s),0);
      const measured=geo.trackDistance(sampled,pauses);
      assert.ok(Math.abs(measured-reference)<1e-6,kind+' with '+step+' m filter');
    }
  }
});
test('stationary drift adds less than 20 metres and slow scrambles still count',()=>{
  const nx=noise(3,3),ny=noise(17,3);
  const still=Array.from({length:1800},(_,i)=>fix(nx(),ny(),i,0));
  for(const step of [0,8,10]){
    const p=step?distanceFilter(still,step):still;
    const measured=geo.trackDistance(p);
    assert.ok(measured<20,step+' m filter gave '+measured+' m');
  }
  const legacy=geo.trackDistance(still.map(({speed,...p})=>p));
  assert.ok(legacy<20);
  for(const speed of [0.15,0.35]){
    const scramble=Array.from({length:151},(_,i)=>fix(i*speed,0,i,speed));
    assert.ok(Math.abs(geo.trackDistance(scramble)-geo.distance(scramble))<0.01);
  }
});
test('browser heights use terrain while iOS barometer readings survive a pause',async()=>{
  const points=[0,1,2,3,4].map((n)=>({...fix(10*n,0,n,1),altitude:n*500}));
  const raw={points,name:'test',source:'browser',elevationSource:'barometer',startedAt:fixTime(0),endedAt:fixTime(4),pauses:[{from:fixTime(1),to:fixTime(3)}]};
  let calls=0;
  const heights=new Map([[fixTime(0),100],[fixTime(1),104],[fixTime(3),500],[fixTime(4),504]]);
  const terrain={sample:async p=>{calls++;return {value:heights.get(p.time)};}};
  const resolved=await fillHikeTerrain(validateDocument(raw,true),terrain);
  assert.equal(calls,4);assert.equal(resolved.elevationSource,'terrain');
  const profile=geo.recordedProfile(resolved);
  assert.deepEqual([profile.gain,profile.loss,profile.max],[8,0,504]);
  assert.equal(profile.samples.at(-1).distance,resolved.distance);
  const barometer=await fillHikeTerrain(validateDocument({...raw,source:'ios'},true),terrain);
  assert.equal(calls,4);assert.equal(barometer.elevationSource,'barometer');assert.equal(geo.recordedProfile(barometer).gain,1000);
});
test('half an hour of stationary jitter without speed or accuracy adds under 100 metres',()=>{
  let seed=3;const rnd=()=>(seed=(seed*16807)%2147483647)/2147483647,g=()=>Math.sqrt(-2*Math.log(rnd()))*Math.cos(2*Math.PI*rnd());
  const ar=n=>{const a=[];let e=3*g();for(let i=0;i<n;i++){e=.97*e+Math.sqrt(1-.97**2)*3*g();a.push(e);}return a;};
  const ex=ar(1800),ey=ar(1800),pts=ex.map((x,i)=>({lat:45+ey[i]/ky,lng:-120+x/kx,time:iso(i)}));
  assert.ok(geo.trackDistance(pts)<100,`30 min standing still: ${geo.trackDistance(pts)} m`);
});

// A walk east at 1.4 m/s, a fix every 7 s (~10 m), with ±4 m GPS zigzag, and one spike 35 m north for a single fix.
const t0=Date.parse('2026-11-21T20:00:00Z'),m=1/111320;
const walk=Array.from({length:40},(_,i)=>({lat:32.72+(i%2?4:-4)*m+(i===20?35*m:0),lng:-117.23+i*10*m/Math.cos(32.72*Math.PI/180),time:new Date(t0+i*7000).toISOString()}));

test('smoothing removes spikes and reduces zigzags while keeping both endpoints',()=>{
  const out=geo.smoothTrack(walk),north=p=>(p.lat-32.72)/m;
  assert.ok(Math.max(...out.map(north))<6,'the 35 m spike is gone');
  const wiggle=pts=>pts.slice(1).reduce((s,p,i)=>s+Math.abs(north(p)-north(pts[i])),0)/geo.distance(pts);
  assert.ok(wiggle(out)<wiggle(walk)/4,`${wiggle(out)} vs ${wiggle(walk)}`);
  assert.deepEqual(out[0],{lat:walk[0].lat,lng:walk[0].lng});assert.deepEqual(out.at(-1),{lat:walk.at(-1).lat,lng:walk.at(-1).lng});
  assert.ok(Math.abs(geo.distance(out)-390)<20,'the drawn length stays about the walked one: '+geo.distance(out));
});

test('smoothing keeps turnarounds and leaves short lines intact',()=>{
  const back=[...walk.slice(0,10),...walk.slice(0,9).reverse()].map((p,i)=>({lat:32.72,lng:p.lng,time:new Date(t0+i*7000).toISOString()}));
  const out=geo.smoothTrack(back),far=Math.max(...out.map(p=>p.lng));
  assert.ok(far>walk[8].lng,'still reaches near the turnaround');
  assert.deepEqual(geo.smoothTrack(walk.slice(0,2)),walk.slice(0,2).map(p=>({lat:p.lat,lng:p.lng})));
});
