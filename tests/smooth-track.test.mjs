import {test} from 'node:test';
import assert from 'node:assert/strict';
import {smoothTrack,distance} from '../public/geo.js';

// A walk east at 1.4 m/s, a fix every 7 s (~10 m), with ±4 m GPS zigzag, and one spike 35 m north for a single fix.
const t0=Date.parse('2026-11-21T20:00:00Z'),m=1/111320;
const walk=Array.from({length:40},(_,i)=>({lat:32.72+(i%2?4:-4)*m+(i===20?35*m:0),lng:-117.23+i*10*m/Math.cos(32.72*Math.PI/180),time:new Date(t0+i*7000).toISOString()}));

test('a recorded track is drawn without its spike and with far less zigzag; its ends stay put',()=>{
  const out=smoothTrack(walk),north=p=>(p.lat-32.72)/m;
  assert.ok(Math.max(...out.map(north))<6,'the 35 m spike is gone');
  const wiggle=pts=>pts.slice(1).reduce((s,p,i)=>s+Math.abs(north(p)-north(pts[i])),0)/distance(pts);
  assert.ok(wiggle(out)<wiggle(walk)/4,`${wiggle(out)} vs ${wiggle(walk)}`);
  assert.deepEqual(out[0],{lat:walk[0].lat,lng:walk[0].lng});assert.deepEqual(out.at(-1),{lat:walk.at(-1).lat,lng:walk.at(-1).lng});
  assert.ok(Math.abs(distance(out)-390)<20,'the drawn length stays about the walked one: '+distance(out));
});

test('a real turnaround is kept (walking speed), short lines pass through',()=>{
  const back=[...walk.slice(0,10),...walk.slice(0,9).reverse()].map((p,i)=>({lat:32.72,lng:p.lng,time:new Date(t0+i*7000).toISOString()}));
  const out=smoothTrack(back),far=Math.max(...out.map(p=>p.lng));
  assert.ok(far>walk[8].lng,'still reaches near the turnaround');
  assert.deepEqual(smoothTrack(walk.slice(0,2)),walk.slice(0,2).map(p=>({lat:p.lat,lng:p.lng})));
});
