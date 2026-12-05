import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openPlanner} from './support/planner.mjs';

test('only public snaps are eligible for browser reuse and a saved bent leg round-trips with its anchors',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rc-snap-cache-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'development',HOST:'127.0.0.1',PROXY_PORT:'',SOCKET_PATH:'',LIDAR_URLS:'',TRAILS_URL:'',OSM_FIXTURE:new URL('./fixtures/network.json',import.meta.url).pathname});
  const request=await openPlanner();
  const call=async(path,data,method)=>{const r=await request('/api/'+path,data,{},method);assert.equal(r.status,200,r.bytes.toString());return JSON.parse(r.bytes);};
  const start={lat:37,lng:-119},end={lat:37,lng:-118.999},leg=await call('snap',{start,end,lenient:true});
  assert.equal(leg.mapOnly,true);assert.equal(leg.points.length,4);
  const anchors=[start,end],legs=[{mode:'snap',points:leg.points}];
  const saved=await call('routes',{name:'Bent trail',points:leg.points,routing:{anchors,legs}});
  const loaded=await call('routes/'+saved.id);
  assert.deepEqual(loaded.points,leg.points);assert.deepEqual(loaded.routing.anchors,anchors);assert.deepEqual(loaded.routing.legs[0].points,legs[0].points);
  const points=Array.from({length:30},(_,i)=>({lat:37.0005+Math.sin(i/6)*.00005,lng:-118.999+i*.0001,time:new Date(1e12+i*20000).toISOString()}));
  await call('activities/east',{name:'Private track',points,startedAt:points[0].time,endedAt:points.at(-1).time},'PUT');
  const learned=await call('snap',{start,end:points.at(-1),lenient:true});
  assert.equal(learned.usedTracks,true);assert.equal(learned.mapOnly,false);
  const failed=await request('/api/snap',{start,end:{lat:37.04,lng:-119}});
  assert.equal(failed.status,400);assert.match(failed.bytes.toString(),/No walkable path/);
});
