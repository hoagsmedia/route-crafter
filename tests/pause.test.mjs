import {test} from 'node:test';
import assert from 'node:assert/strict';
import {playbackTimeline} from '../public/playback.js';
import {activityStats,trackSegments,trackDistance,pausedMs,clipPauses,distance} from '../public/geo.js';
import {validateDocument} from '../lib/geo.mjs';
import {trimActivity} from '../public/trim.js';
import {withTracks} from '../lib/tracks.mjs';

const at=min=>new Date(Date.UTC(2026,10,14,8,0)+min*60000).toISOString();
// Walk north for 3 minutes, pause (drive 1 km east), resume and walk north again.
const points=[0,1,2].map(i=>({lat:37.70+i*0.001,lng:-119.60,time:at(i)})).concat([10,11,12].map((m,i)=>({lat:37.70+i*0.001,lng:-119.589,time:at(m)})));
const pauses=[{from:at(2.5),to:at(9.5)}];
const activity={name:'Paused hike',points,checkpoints:[],pauses,startedAt:at(0),endedAt:at(12),source:'browser'};

test('pauses split the track and exclude paused fixes from distance, climb and playback',()=>{
  const straight=[0,1,2,10,11,12].map((m,i)=>({lat:37.70+i*0.001,lng:-119.6,time:at(m),altitude:100+i*5}));
  for(const fixes of [points,straight]){
    assert.deepEqual(trackSegments(fixes,[]),[fixes]);
    assert.deepEqual(trackSegments(fixes,undefined),[fixes]);
    assert.equal(trackDistance(fixes,[]),distance(fixes));
    assert.deepEqual(trackSegments(fixes,pauses).map(s=>s.length),[3,3]);
    assert.equal(trackDistance(fixes,pauses),distance(fixes.slice(0,3))+distance(fixes.slice(3)));
  }
  assert.ok(distance(points)-trackDistance(points,pauses)>900,'the 1 km drive is not counted');
  assert.equal(pausedMs({pauses}),7*60000);
  // A pause ending exactly on a fix: that fix is walked again (it is not strictly inside).
  assert.deepEqual(trackSegments(straight,[{from:at(2.5),to:at(10)}]).map(s=>s.length),[3,3]);
  // Fixes inside a pause make a segment of their own and leave distance, climb and playback alone.
  const inner=[...straight.slice(0,3),{lat:38,lng:-119,time:at(5),altitude:900},...straight.slice(3)];
  assert.deepEqual(trackSegments(inner,pauses).map(s=>s.length),[3,1,3]);
  assert.equal(trackDistance(inner,pauses),trackDistance(straight,pauses));
  const end=at(12);
  assert.equal(activityStats({points:inner,pauses,startedAt:at(0),endedAt:end}).climb,activityStats({points:straight,pauses,startedAt:at(0),endedAt:end}).climb);
  const a=playbackTimeline(inner,pauses),b=playbackTimeline(straight,pauses);
  assert.equal(a.length,b.length);assert.equal(a.total,b.total);assert.equal(a.times.length,inner.length);
});

test('the server keeps valid pauses, measures without the gap, and rejects bad ones',()=>{
  const saved=validateDocument(activity,true);
  assert.deepEqual(saved.pauses,pauses);
  assert.equal(saved.distance,trackDistance(points,pauses));
  assert.equal(validateDocument({...activity,pauses:undefined},true).pauses,undefined);
  for(const bad of [[{from:at(5),to:at(4)}],[{from:at(-1),to:at(1)}],[{from:at(11),to:at(13)}],[{from:at(3),to:at(6)},{from:at(5),to:at(7)}],[{from:'soon',to:at(2)}],'all'])
    assert.throws(()=>validateDocument({...activity,pauses:bad},true),/Invalid pauses/);
});

test('clipping keeps pauses inside the range and closes an unfinished one',()=>{
  assert.deepEqual(clipPauses([{from:at(2.5)}],at(0),at(12)),[{from:at(2.5),to:at(12)}]);
  assert.deepEqual(clipPauses([{from:at(13)}],at(0),at(12)),[],'a pause after the last fix is dropped');
  assert.deepEqual(clipPauses(pauses,at(5),at(12)),[{from:at(5),to:at(9.5)}]);
});

test('trimming a paused track keeps only the pauses that remain',()=>{
  const first=trimActivity(activity,0,2);
  assert.equal(first.pauses,undefined);assert.equal(first.distance,distance(points.slice(0,3)));
  const both=trimActivity(activity,1,4);
  assert.deepEqual(both.pauses,pauses);assert.equal(both.distance,distance(points.slice(1,3))+distance(points.slice(3,5)));
});

test('a paused stretch does not become a walkable trail',()=>{
  const box={south:37.6,north:37.8,west:-119.7,east:-119.5};
  const ways=t=>withTracks({elements:[]},[t],box).network.elements.filter(e=>e.type==='way'&&e.tags.source==='track');
  assert.equal(ways({points,pauses}).length,2,'one walked trail per segment');
  assert.equal(ways({points}).length,1);
});

test('an elevation profile excludes both distance and climb across a paused drive',async()=>{
  const {Terrain}=await import('../lib/terrain.mjs'),{DatabaseSync}=await import('node:sqlite');
  const t=new Terrain(new DatabaseSync(':memory:'));
  const flat=points.map(({lat,lng})=>({lat,lng})),walked=distance(flat.slice(0,3))+distance(flat.slice(3));
  // Check a flat drive and one that gains 300 metres.
  for(const rise of [0,300]){
    t.sample=async p=>({value:p.lng>-119.595?100+rise:100,lidar:true});
    const paused=await t.profile(flat,{breaks:new Set([3])}),continuous=await t.profile(flat);
    assert.equal(Math.round(paused.samples.at(-1).distance),Math.round(walked));
    assert.ok(continuous.samples.at(-1).distance>walked+900);
    assert.equal(Math.round(paused.gain),0);assert.equal(paused.max,100+rise);
    if(rise)assert.ok(continuous.gain>=290,'without the break the step counts as climb');
  }
});

test('KML and GeoJSON keep pause breaks, single fixes and altitude',async()=>{
  const {exportKML,toGeoJSON}=await import('../public/interchange.js');
  const points=[0,1,3].map(i=>({lat:37,lng:i,altitude:100+i,time:new Date(i*60000).toISOString()}));
  const hike={name:'Paused hike',points,pauses:[{from:points[1].time,to:points[2].time}]};
  const parts=toGeoJSON([hike]).features.map(f=>f.geometry);
  assert.deepEqual(parts,[{type:'LineString',coordinates:[[0,37,100],[1,37,101]]},{type:'Point',coordinates:[3,37,103]}]);
  const kml=exportKML([hike]);assert.match(kml,/<LineString><coordinates>0,37,100 1,37,101<\/coordinates><\/LineString>/);
  assert.match(kml,/<Point><coordinates>3,37,103<\/coordinates><\/Point>/);
});

test('long browser uploads retain timestamps, fixes, distance and retry IDs at the split',async()=>{
  const {recordingParts}=await import('../public/geo.js');
  const points=Array.from({length:100001},(_,i)=>({lat:37,lng:-119+i*1e-8,time:new Date(i*1000).toISOString()}));
  const rec={id:'r',name:'Long hike',points,startedAt:points[0].time,endedAt:points.at(-1).time,pauses:[{from:points[99998].time,to:points.at(-1).time}]};
  const parts=[...recordingParts(rec)];assert.deepEqual(parts.map(p=>p.id),['r-part-1','r-part-2']);
  assert.deepEqual(parts.map(p=>p.points.length),[100000,2]);
  assert.equal(parts[0].points.at(-1),parts[1].points[0]);assert.equal(parts[0].pauses[0].to,parts[1].pauses[0].from);
});

test('an instantaneous pause keeps both incident legs',()=>{
  const points=[0,1,2].map(i=>({lat:i*.01,lng:0,time:new Date(i*1000).toISOString()}));
  assert.equal(trackDistance(points,[{from:points[1].time,to:points[1].time}]),distance(points));
});
