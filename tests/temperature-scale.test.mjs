import test from 'node:test';
import assert from 'node:assert/strict';
import {normalise,autoColor,autoScale,freezingElevation,rangeText} from '../public/temperature-scale.js';

test('auto scale normalises against the range in view, never tighter than 2 °C',()=>{
  // An all-below-freezing mountain (-16 °C to -3 °C) still spans the whole scale.
  assert.equal(normalise(3.2,3.2,26.6),0);assert.equal(normalise(26.6,3.2,26.6),1);assert.ok(Math.abs(normalise(14.9,3.2,26.6)-.5)<1e-9);
  assert.equal(normalise(-40,3.2,26.6),0);assert.equal(normalise(90,3.2,26.6),1);
  // Flat ground one degree apart is not stretched to full contrast.
  assert.ok(Math.abs(normalise(51,50,51)-1/3.6)<1e-9);assert.equal(normalise(50,50,50),0);
  assert.deepEqual(autoScale(3.21,26.59),{min:3,max:27});assert.equal(autoScale(Infinity,-Infinity),null);
});
test('auto colours: blue and red at about 20 %, nearly clear mid-range',()=>{
  assert.deepEqual(autoColor(0),[0x4a,0x90,0xd9,51]);assert.deepEqual(autoColor(1),[0xe6,0x6c,0x55,51]);
  assert.equal(autoColor(.5)[3],5);assert.ok(autoColor(.25)[3]>autoColor(.4)[3]);
  assert.deepEqual(autoColor(.49).slice(0,3),[0x4a,0x90,0xd9]);assert.deepEqual(autoColor(.51).slice(0,3),[0xe6,0x6c,0x55]);
});
test('freezing line: the lapse-rate elevation, only when freezing is strictly inside the range',()=>{
  const lapse=.0118;
  // 55.6 °F at sea level reaches 32 °F 2000 m up.
  assert.equal(freezingElevation(20,50,55.6,lapse),2000);assert.equal(freezingElevation(20,50,55.7,lapse),2010);
  assert.equal(freezingElevation(3.2,26.6,40,lapse),null);assert.equal(freezingElevation(33,60,80,lapse),null);
  assert.equal(freezingElevation(32,50,55.6,lapse),null);assert.equal(freezingElevation(20,32,55.6,lapse),null);
  assert.equal(freezingElevation(20,50,NaN,lapse),null);assert.equal(freezingElevation(20,50,55.6,0),null);
  assert.equal(freezingElevation(31,33,32.05,lapse),null);// at or below sea level: nothing to draw
});
test('legend range reads "A to B" in the chosen unit',()=>{
  const c=f=>Math.round((f-32)/1.8)+'°C',f=v=>Math.round(v)+'°F';
  assert.equal(rangeText(3.2,26.6,c),'-16°C to -3°C');assert.equal(rangeText(3.2,26.6,f),'3°F to 27°F');
});
