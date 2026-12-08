import test from 'node:test';
import assert from 'node:assert/strict';
import {distance,recordedProfile,trackDistance,walkedSegments} from '../public/geo.js';
import {fillHikeTerrain} from '../lib/hike-elevation.mjs';
import {validateDocument} from '../lib/geo.mjs';

const epoch=Date.UTC(2026,5,1);
const iso=i=>new Date(epoch+1000*i).toISOString();
const north=6371000*Math.PI/180,east=north*Math.cos(34*Math.PI/180);
const fix=(x,y,i,speed)=>({lat:34+y/north,lng:-117+x/east,time:iso(i),speed,accuracy:5});
function distanceFilter(points,threshold){
  const kept=[points[0]];
  for(const point of points.slice(1))if(distance([kept.at(-1),point])>=threshold)kept.push(point);
  return kept;
}
function noise(seed,sigma){
  const uniform=()=>(seed=seed*16807%2147483647)/2147483647;
  const normal=()=>Math.sqrt(-2*Math.log(uniform()))*Math.cos(2*Math.PI*uniform());
  let e=0;
  return ()=>{e=0.97*e+sigma*Math.sqrt(1-0.97**2)*normal();return e;};
}
test('count moving fixes around switchbacks and winding trail, including the short tail at two pauses',()=>{
  for(const kind of ['switchbacks','winding','pauses']){
    const xNoise=noise(62,1.5),yNoise=noise(76,1.5);
    const points=Array.from({length:901},(_,i)=>{
      const d=i*1.2,lap=Math.floor(d/42),s=d%42;
      const x=kind==='switchbacks'?(lap%2?40-Math.min(40,s):Math.min(40,s)):d;
      const y=kind==='switchbacks'?2*lap+Math.max(0,s-40):8*Math.sin(d/18);
      return fix(x+xNoise(),y+yNoise(),i,1.2);
    });
    const pauses=kind==='pauses'?[{from:iso(97),to:iso(150)},{from:iso(513),to:iso(560)}]:[];
    for(const step of [0,8,10]){
      const sampled=step?distanceFilter(points,step):points;
      const reference=walkedSegments(sampled,pauses).reduce((sum,s)=>sum+distance(s),0);
      const measured=trackDistance(sampled,pauses);
      assert.ok(Math.abs(measured-reference)<1e-6);
      console.log(kind,step,'m filter:',measured.toFixed(2),'m');
    }
  }
});
test('standing for half an hour with correlated drift, and a slow scramble',()=>{
  const nx=noise(3,3),ny=noise(17,3);
  const still=Array.from({length:1800},(_,i)=>fix(nx(),ny(),i,0));
  for(const step of [0,8,10]){
    const p=step?distanceFilter(still,step):still;
    const measured=trackDistance(p);
    console.log('stationary',step,'m filter:',measured.toFixed(2),'m');
    assert.ok(measured<20);
  }
  const legacy=trackDistance(still.map(({speed,...p})=>p));
  console.log('stationary without speed at 1 Hz:',legacy.toFixed(2),'m');
  assert.ok(legacy<20);
  for(const speed of [0.15,0.35]){
    const scramble=Array.from({length:151},(_,i)=>fix(i*speed,0,i,speed));
    assert.ok(Math.abs(trackDistance(scramble)-distance(scramble))<0.01);
  }
});
test('unknown GPS and browser heights use terrain, and a real pause resets ascent',async()=>{
  const points=[0,1,2,3,4].map((n)=>({...fix(10*n,0,n,1),altitude:n*500}));
  const raw={points,name:'test',source:'browser',elevationSource:'barometer',startedAt:iso(0),endedAt:iso(4),pauses:[{from:iso(1),to:iso(3)}]};
  let calls=0;
  const heights=new Map([[iso(0),100],[iso(1),104],[iso(3),500],[iso(4),504]]);
  const terrain={sample:async p=>{calls++;return {value:heights.get(p.time)};}};
  const resolved=await fillHikeTerrain(validateDocument(raw,true),terrain);
  assert.equal(calls,4);assert.equal(resolved.elevationSource,'terrain');
  const profile=recordedProfile(resolved);
  assert.deepEqual([profile.gain,profile.loss,profile.max],[8,0,504]);
  assert.equal(profile.samples.at(-1).distance,resolved.distance);
  const barometer=await fillHikeTerrain(validateDocument({...raw,source:'ios'},true),terrain);
  assert.equal(calls,4);assert.equal(barometer.elevationSource,'barometer');assert.equal(recordedProfile(barometer).gain,1000);
});
