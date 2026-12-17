import {test} from 'node:test';
import assert from 'node:assert/strict';
import {trimActivity,trimRange} from '../public/trim.js';
import {distance} from '../public/geo.js';

const t0=Date.parse('2026-11-14T08:00:00Z');
const timed=Array.from({length:10},(_,i)=>({lat:37.7+i*0.001,lng:-119.6,time:new Date(t0+i*60000).toISOString()}));
const activity={id:'a1',name:'Morning hike',points:timed,checkpoints:[],startedAt:timed[0].time,endedAt:timed[9].time,source:'ios',distance:distance(timed),updatedAt:'2026-11-14T09:00:00.000Z'};

test('trimming keeps the chosen points and takes times from them',()=>{
  const now=new Date('2026-11-15T12:00:00Z'),out=trimActivity(activity,2,7,now);
  assert.equal(out.points.length,6);
  assert.deepEqual(out.points[0],timed[2]);assert.deepEqual(out.points.at(-1),timed[7]);
  assert.equal(out.startedAt,timed[2].time);assert.equal(out.endedAt,timed[7].time);
  assert.equal(out.distance,distance(timed.slice(2,8)));
  assert.equal(out.trimmedAt,now.toISOString());
  assert.equal(out.id,'a1');assert.equal(out.source,'ios');
  assert.equal(activity.points.length,10,'the original is not modified');
});

test('untimed points keep the original start and end times',()=>{
  const plain={...activity,points:timed.map(({lat,lng})=>({lat,lng}))},out=trimActivity(plain,1,4);
  assert.equal(out.startedAt,activity.startedAt);assert.equal(out.endedAt,activity.endedAt);
});

test('a trim must keep at least two points inside the track',()=>{
  for(const [a,b] of [[3,3],[5,2],[-1,4],[0,10],[0.5,4]])assert.throws(()=>trimActivity(activity,a,b),/at least two points/);
});

test('trim previews and writes use the same recorded endpoints',()=>{
  const item={points:Array.from({length:8},(_,i)=>({lat:i,lng:0})),assumed:[{from:1,to:5}]};
  assert.match(trimRange(item,0,7).reason,/Move an endpoint/);
  assert.throws(()=>trimActivity(item,0,7),/Move an endpoint/);
  assert.deepEqual(trimRange(item,2,7),{from:5,to:7,reason:''});
  assert.deepEqual(trimActivity(item,2,7).points,item.points.slice(5));
  assert.match(trimRange(item,2,4).reason,/two recorded points/);
  assert.throws(()=>trimActivity(item,2,4),/two recorded points/);
});
