import {test} from 'node:test';
import assert from 'node:assert/strict';
import {playbackTimeline,positionAt,playable,clock} from '../public/playback.js';
import {distance} from '../public/geo.js';

const at=min=>new Date(Date.UTC(2026,10,14,8,0)+min*60000).toISOString();
// Three minutes walking north, a 7-minute pause (drive 1 km east), three minutes walking north again.
const points=[0,1,2].map(i=>({lat:37.70+i*0.001,lng:-119.60,time:at(i),altitude:100+i*10})).concat([10,11,12].map((m,i)=>({lat:37.70+i*0.001,lng:-119.589,time:at(m),altitude:200})));
const pauses=[{from:at(2.5),to:at(9.5)}];

test('the timeline is moving time: a pause adds no time or distance',()=>{
  const line=playbackTimeline(points,pauses);
  assert.equal(line.total,5*60000,'12 min elapsed minus 7 min paused');
  assert.equal(Math.round(line.length),Math.round(distance(points.slice(0,3))+distance(points.slice(3))));
  assert.deepEqual(line.times,[0,60000,120000,180000,240000,300000]);
  assert.equal(playbackTimeline(points,[]).total,12*60000,'without the pause, real elapsed time');
});

test('positions are interpolated between points, and jump across a pause',()=>{
  const line=playbackTimeline(points,pauses);
  const half=positionAt(points,line,30000);
  assert.ok(Math.abs(half.lat-37.7005)<1e-9);assert.equal(half.lng,-119.6);assert.equal(half.altitude,105);assert.equal(half.index,0);
  assert.equal(positionAt(points,line,145000).lng,-119.6);
  assert.equal(positionAt(points,line,155000).lng,-119.589);
  const after=positionAt(points,line,210000);// 30 s after the first resumed fix
  assert.ok(Math.abs(after.lat-37.7005)<1e-9);assert.equal(after.lng,-119.589,'already on the far side of the pause');
  assert.deepEqual(positionAt(points,line,-5).index,0);assert.equal(positionAt(points,line,9e9).index,points.length-1);
});

test('only tracks with timestamps on every point can play',()=>{
  assert.equal(playable(points),true);
  assert.equal(playable(points.map(({lat,lng})=>({lat,lng}))),false);
  assert.equal(playable(points.slice(0,1)),false);
});

test('a GPS timestamp that goes backwards adds no time',()=>{
  const glitch=[{lat:0,lng:0,time:at(0)},{lat:0,lng:.001,time:at(2)},{lat:0,lng:.002,time:at(1)},{lat:0,lng:.003,time:at(3)}];
  assert.equal(playbackTimeline(glitch).total,3*60000);
});

test('the playback clock rounds seconds into minutes and minutes into hours',()=>{
  assert.equal(clock(65000),'1:05');assert.equal(clock(3723000),'1:02:03');
  assert.equal(clock(59600),'1:00');assert.equal(clock(3599600),'1:00:00');
});
