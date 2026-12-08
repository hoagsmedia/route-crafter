// Lock-down tests for Route Crafter calculations: they pin behaviour that is correct.
import test from 'node:test';
import assert from 'node:assert/strict';
globalThis.window??={dispatchEvent(){},addEventListener(){}};globalThis.localStorage??={getItem(){return null},setItem(){},removeItem(){}};globalThis.CustomEvent??=class{constructor(t){this.type=t}};
const geo=await import('../public/geo.js'),pace=await import('../public/pace.js'),units=await import('../public/units.js'),pb=await import('../public/playback.js'),{Terrain}=await import('../lib/terrain.mjs');
const close=(a,b,tol,msg)=>assert.ok(Math.abs(a-b)<=tol,`${msg}: ${a} vs ${b}`);
const iso=s=>new Date(Date.UTC(2026,5,1,8)+s*1000).toISOString();
const mock=f=>{const t=Object.create(Terrain.prototype);t.sample=async p=>({value:f(p),lidar:false});return t;};

test('haversine matches independent references (R = 6,371,000 m)',()=>{
  close(geo.distance([{lat:0,lng:0},{lat:1,lng:0}]),111194.927,0.01,'1° of latitude');
  close(geo.distance([{lat:0,lng:179.9},{lat:0,lng:-179.9}]),22238.985,0.01,'across the antimeridian');
  close(geo.distance([{lat:51.5007,lng:-0.1246},{lat:40.6892,lng:-74.0445}]),5574840,50,'London–NYC (haversine ref)');
  assert.equal(geo.distance([]),0);assert.equal(geo.distance([{lat:1,lng:1}]),0);assert.equal(geo.distance([{lat:1,lng:1},{lat:1,lng:1}]),0);
});
test('leg joins are not double counted; out & back is exactly twice the way out',async()=>{
  const {flatten,outAndBackPath}=await import('../public/route-edit.js');
  const A={lat:45,lng:-120},B={lat:45.01,lng:-120},C={lat:45.01,lng:-119.99};
  const routing={anchors:[A,B,C],legs:[{mode:'point',points:[A,B]},{mode:'point',points:[B,C]}]};
  close(geo.distance(flatten(routing)),geo.distance([A,B])+geo.distance([B,C]),1e-6,'two legs');
  close(geo.distance(outAndBackPath(routing)),2*geo.distance(flatten(routing)),1e-6,'out & back');
});
test('trackDistance never bridges a pause and leaves out fixes logged inside it',()=>{
  const kx=111194.93*Math.cos(45*Math.PI/180),pts=[];for(let i=0;i<30;i++)pts.push({lat:45,lng:-120+i*10/kx,time:iso(i*10)});
  close(geo.trackDistance(pts),290,0.5,'no pause');
  close(geo.trackDistance(pts,[{from:iso(95),to:iso(195)}]),180,0.5,'pause 95–195 s');
});
test('climb: 3 m dead band hysteresis',()=>{
  assert.deepEqual(geo.climb([100,102,101,103,99]),{gain:3,loss:4});
  assert.deepEqual(geo.climb([0,2.9,0,2.9]),{gain:0,loss:0});
  assert.deepEqual(geo.climb([0,10,0,10]),{gain:20,loss:10});
  assert.deepEqual(geo.climb([]),{gain:0,loss:0});
});
test('Tobler pace: flat, +10 %, −5 % (peak) and −10 % per km, default pace',()=>{
  const m=(a,b)=>pace.profileEffort([{distance:0,altitude:a},{distance:1000,altitude:b}]).movingMinutes;
  close(m(100,100),60/(4.8*Math.exp(-0.175)),1e-9,'flat 14.89 min');
  close(m(0,100),60/(4.8*Math.exp(-0.525)),1e-9,'+10% 21.13 min');
  close(m(50,0),12.5,1e-9,'−5% 12.50 min');
  close(m(100,0),m(100,100),1e-9,'−10% equals flat');
  close(pace.profileEffort([{distance:0,altitude:100},{distance:1000,altitude:100}]).trailMinutes,14.8906*1.17,1e-3,'break factor 1.17');
  close(pace.altitudeFactor(4000),1/1.08,1e-12,'8 % slower per 1,000 m above 3,000 m');
});
test('profileEffort rejects empty and NaN-only profiles',()=>{
  assert.equal(pace.profileEffort([]),null);
  assert.equal(pace.profileEffort([{distance:0,altitude:NaN},{distance:500,altitude:NaN}]),null);
});
test('unit constants: 1 mi = 1609.344 m, 1 km = 1000 m, ft rounding',()=>{
  units.setUnits('imperial');
  assert.equal(units.formatDistance(1609.344),'1.00 mi');assert.equal(units.formatDistance(16093.44),'10.0 mi');
  assert.equal(units.formatElevation(1000),'3,281 ft');assert.equal(units.formatElevation(8848.86),'29,032 ft');
  units.setUnits('metric');
  assert.equal(units.formatDistance(1000),'1.00 km');assert.equal(units.formatElevation(1000.4),'1,000 m');
});
test('time formatting never shows :60 or "60 min"',()=>{
  assert.equal(pb.clock(59600),'1:00');assert.equal(pb.clock(3599600),'1:00:00');
  assert.equal(units.formatMinutes(59.6),'1 h 00 min');assert.equal(units.formatMinutes(119.5),'2 h 00 min');
});
test('server profile: x-axis ends at the route length; climb is not added across a break',async()=>{
  const kx=111194.93*Math.cos(45*Math.PI/180),line=[];for(let x=0;x<=2000;x+=10)line.push({lat:45,lng:-120+x/kx});
  const p=await mock(p=>1000+((p.lng+120)*kx)/10).profile(line);
  close(p.samples.at(-1).distance,geo.distance(line),1e-6,'axis end');close(p.gain,200,0.5,'gain');assert.equal(p.loss,0);
  close(p.min,1000,1e-6,'low');close(p.max,1200,1e-6,'high');
});
