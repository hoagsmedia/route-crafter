import {test} from 'node:test';
import assert from 'node:assert/strict';
import {calculate} from '../public/route-edit.js';
import {validateDocument,checkNewGaps} from '../lib/geo.mjs';

// Alex 2026-11-21: a member drew straight lines across the continent. At most 60 km between neighbouring route points,
// in every mode, in the editor and on the server.
const A={lat:37.74,lng:-119.57},near={lat:37.9,lng:-119.4},far={lat:38.5,lng:-119.0};// ~23 km, ~98 km

test('the editor refuses a straight leg longer than 60 km, and keeps a shorter one',async()=>{
  const ok=await calculate({anchors:[A,near],legs:[{mode:'point',points:[A,near]}]},[0],null);
  assert.equal(ok.legs[0].points.length,2);
  await assert.rejects(calculate({anchors:[A,far],legs:[{mode:'point',points:[A,far]}]},[0],null),/60 km/);
});

test('the server refuses a new straight leg over 60 km (route or line); old ones and tracks never block a save',()=>{
  const longLeg={anchors:[A,far],legs:[{mode:'point',points:[A,far]}]};
  assert.throws(()=>checkNewGaps({routing:longLeg},null),/60 km/);
  assert.throws(()=>checkNewGaps({routing:{anchors:[],legs:[]},lines:[{id:'l1',routing:longLeg}]},null),/60 km/);
  checkNewGaps({routing:longLeg},{routing:longLeg});// saved before the rule: still saves
  checkNewGaps({routing:{anchors:[far,A],legs:[{mode:'point',points:[far,A]}]}},{routing:longLeg});// reversed, same leg
  checkNewGaps({routing:{anchors:[A,far],legs:[{mode:'point',points:[A,near,far]}]}},null);// a track with a GPS gap
  checkNewGaps({routing:{anchors:[A,near],legs:[{mode:'point',points:[A,near]}]}},null);
  // Imports and hike copies (no routing) save whatever their gaps.
  assert.equal(validateDocument({name:'Far',points:[A,far],checkpoints:[]}).points.length,2);
});

import {checkWater} from '../public/route-edit.js';
test('the editor refuses a straight leg into open water or across it, and lets everything through when it cannot check',async()=>{
  const leg=(mode,points,extra={})=>({anchors:[points[0],points.at(-1)],legs:[{mode,points,...extra}]});
  const answer=lines=>async ls=>{assert.equal(ls.length,lines.length);return {available:true,lines};};
  await assert.rejects(checkWater(leg('point',[A,near]),[0],answer([{run:0,start:false,end:true}])),/lake or the sea/);
  await assert.rejects(checkWater(leg('point',[A,near]),[0],answer([{run:400,start:false,end:false}])),/crosses open water/);
  await checkWater(leg('point',[A,near]),[0],answer([{run:60,start:false,end:false}]));// a short stretch (a cove, a bank) is fine
  // Traced, recorded and imported legs (more than two points) are never sent.
  {let sent=null;await checkWater(leg('point',[A,{lat:37.75,lng:-119.56},near]),[0],async ls=>{sent=ls;return {available:true,lines:[]};});assert.equal(sent,null);}
  // Snapped legs: only their straight (off-trail) ends are asked about; a trail over a bridge is never sent.
  let sent=null;await checkWater(leg('snap',[A,{lat:37.75,lng:-119.56},near]),[0],async ls=>{sent=ls;return {available:true,lines:[]};});assert.equal(sent,null);
  await assert.rejects(checkWater(leg('snap',[A,{lat:37.75,lng:-119.56},near],{offTrail:[[1,2]]}),[0],answer([{run:0,start:false,end:true}])),/lake or the sea/);
  await checkWater(leg('point',[A,near]),[0],async()=>{throw Error('offline');});
  await checkWater(leg('point',[A,near]),[0],async()=>({available:false,lines:[{run:999,start:true,end:true}]}));
});
