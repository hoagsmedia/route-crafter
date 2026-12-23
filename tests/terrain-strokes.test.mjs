import test from 'node:test';
import assert from 'node:assert/strict';
import {groundHeight} from '../public/terrain-strokes.js';

const map=(state,elevation=0)=>({transform:{tileZoom:12},terrain:{getElevationAndDEMStateForLngLat:(ll,zoom)=>{assert.equal(zoom,12);return {elevation,demState:state};}}});

test('3D route height: unloaded ground is unknown, never sea level (a far stretch sank under the mountains)',()=>{
  assert.equal(groundHeight(map('loading'),{lng:-118.3,lat:36.5}),null);
  assert.equal(groundHeight(map('none'),{lng:-118.3,lat:36.5}),null);
  assert.equal(groundHeight(map('loaded',3650),{lng:-118.3,lat:36.5}),3650);
  // Real ground at 0 m (the coast) is still 0, not unknown.
  assert.equal(groundHeight(map('loaded',0),{lng:-117.3,lat:33.0}),0);
  assert.equal(groundHeight({terrain:null},{lng:0,lat:0}),null);
  // MapLibre builds that keep the transform on the camera only.
  const cam={_camera:{transform:{tileZoom:12}},terrain:map('loaded',2500).terrain};
  assert.equal(groundHeight(cam,{lng:-118.3,lat:36.5}),2500);
  // No tile zoom at all: the plain query, never a throw that would hide every route.
  assert.equal(groundHeight({terrain:{getElevationAndDEMStateForLngLat(){throw Error('no zoom');}},queryTerrainElevation:()=>1200},{lng:0,lat:0}),1200);
});

test('3D: hidden route shows through hills at full strength looking down, only faintly near the horizon',async()=>{
  const {ghostTilt}=await import('../public/terrain-strokes.js');
  assert.equal(ghostTilt(0),1);assert.equal(ghostTilt(55),1);
  assert.ok(Math.abs(ghostTilt(70)-.2)<1e-9);assert.ok(Math.abs(ghostTilt(85)-.2)<1e-9);
  assert.ok(ghostTilt(62)<1&&ghostTilt(62)>.2);
});

test('3D route width follows perspective: thinner far away, within limits',async()=>{
  const {perspectiveWidth}=await import('../public/terrain-strokes.js');
  assert.equal(perspectiveWidth(100,100),1);
  assert.equal(perspectiveWidth(100,400),.55);
  assert.ok(Math.abs(perspectiveWidth(100,200)-Math.SQRT1_2)<1e-9);
  assert.equal(perspectiveWidth(100,10),1.15);
});

test('3D: tiny back-and-forth jitter is drawn straight, real side trips and the ends stay',async()=>{
  const {untwist}=await import('../public/terrain-strokes.js');
  const d=1/111320; // about a metre of latitude
  // 4 m spike where two legs meet
  assert.deepEqual(untwist([[0,0],[0,20*d],[0,24*d],[0,21*d],[0,40*d]]),[[0,0],[0,20*d],[0,21*d],[0,40*d]]);
  // repeated point
  assert.deepEqual(untwist([[0,0],[0,0],[0,5*d]]),[[0,0],[0,5*d]]);
  // a 200 m side trip and back stays
  const trip=[[0,0],[0,100*d],[0,300*d],[0,100*d],[0.001,100*d]];
  assert.deepEqual(untwist(trip),trip);
  // a gentle bend stays
  const bend=[[0,0],[0,5*d],[3*d,8*d]];assert.deepEqual(untwist(bend),bend);
});

test('3D: far route stretches fade toward the haze, nearer ones are untouched',async()=>{
  const {distanceHaze,hazed}=await import('../public/terrain-strokes.js');
  assert.equal(distanceHaze(100,80),0);assert.equal(distanceHaze(100,100),0);
  assert.equal(distanceHaze(100,200),.5);assert.equal(distanceHaze(100,900),1);
  const core=[.2,.5,.3,1],far=hazed(core,1);
  assert.ok(far[3]<1&&far[3]>.7);assert.ok(far[0]>core[0]&&far[2]>core[2]);
  assert.deepEqual(hazed(core,0),core);
});
