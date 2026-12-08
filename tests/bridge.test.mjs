import {test} from 'node:test';
import assert from 'node:assert/strict';
import {gapEnds,forgottenResumes,pathBetween,pathAlong,choosePath,fillGap,assumedLines,recordedSegments} from '../public/bridge.js';
import {trimActivity} from '../public/trim.js';
import {validateDocument} from '../lib/geo.mjs';

// An out & back along a line of longitude: out over 20 points, back the same way. On the way back the hiker paused
// at point 25 and forgot to resume until point 34 (nothing recorded in between).
const at=(i,lng)=>({lat:37,lng,time:new Date(Date.UTC(2026,10,1,10,i)).toISOString(),altitude:1000+lng*0});
const out=Array.from({length:21},(_,i)=>at(i,-119+i*.002)),back=Array.from({length:20},(_,i)=>at(21+i,-119+(19-i)*.002));
const recorded=[...out,...back.slice(0,5),...back.slice(13)];
const hike=()=>validateDocument({name:'Ridge',points:recorded,checkpoints:[],startedAt:recorded[0].time,endedAt:recorded.at(-1).time,
  pauses:[{from:back[4].time,to:back[13].time,walked:1600}],source:'ios'},true);

test('a pause where the hiker reappeared elsewhere is a forgotten resume; a rest stop is not',()=>{
  const h=hike(),g=gapEnds(h,0);
  assert.equal(h.pauses[0].walked,1600,'the step counter distance is kept with the pause');
  assert.ok(g.straight>1400&&g.straight<1700);assert.equal(forgottenResumes(h).length,1);
  // A rest stop: recording paused and resumed a few metres apart.
  const still=[at(0,-119),at(1,-119.0001),at(9,-119.0002),at(10,-119.002)];
  const rest=validateDocument({name:'Rest',points:still,checkpoints:[],startedAt:still[0].time,endedAt:still.at(-1).time,pauses:[{from:still[1].time,to:still[2].time}],source:'ios'},true);
  assert.equal(forgottenResumes(rest).length,0,'resumed about where it paused');
});

test('an out & back fills the gap from its own other pass, with times spread across the pause',()=>{
  const h=hike(),g=gapEnds(h,0),A=h.points[g.a],B=h.points[g.b];
  const self=pathAlong(h,A,B,{skip:[A,B]});assert.ok(self&&self.points.length>5,'the outbound pass covers the gap');
  const pick=choosePath([{...self,source:'outAndBack'},{points:[A,B],m:g.straight,source:'straight'}],g.straight,h.pauses[0].walked);
  assert.equal(pick.source,'outAndBack');
  const filled=validateDocument(fillGap(h,0,pick.points,pick.source),true);
  assert.equal(filled.pauses,undefined,'the pause became walking time');
  assert.equal(filled.assumed.length,1);const r=filled.assumed[0];assert.equal(filled.points[r.from].time,A.time);assert.equal(filled.points[r.to].time,B.time);
  const times=filled.points.map(p=>Date.parse(p.time));assert.ok(times.every((t,i)=>!i||t>=times[i-1]),'times stay in order');
  assert.ok(filled.distance>h.distance+1000,'the walked gap now counts');assert.ok(filled.trimmedAt,'a re-uploaded original cannot undo it');
  assert.equal(assumedLines(filled).length,1);
});

test('the step counter picks the path whose length matches; without it a wildly long path is skipped',()=>{
  const short={points:[{lat:0,lng:0},{lat:0,lng:.01}],m:1100,source:'trails'},long={points:[{lat:0,lng:0},{lat:0,lng:.03}],m:3100,source:'history'};
  assert.equal(choosePath([long,short],1000,1150).source,'trails');
  assert.equal(choosePath([long,short],1000).source,'history','within three times the straight gap, trust order wins');
  assert.equal(choosePath([{...long,m:9000},short],1000).source,'trails');
});

test('trimming keeps assumed stretches in place and drops ones cut away; bad assumed ranges are refused on save',()=>{
  const h=hike(),g=gapEnds(h,0),filled=validateDocument(fillGap(h,0,pathAlong(h,h.points[g.a],h.points[g.b],{skip:[h.points[g.a],h.points[g.b]]}).points,'outAndBack'),true);
  const r=filled.assumed[0],kept=trimActivity(filled,2,filled.points.length-1);
  assert.deepEqual(kept.assumed,[{...r,from:r.from-2,to:r.to-2}]);
  assert.equal(trimActivity(filled,0,r.from).assumed,undefined,'a stretch cut to one point goes');
  assert.throws(()=>validateDocument({...filled,assumed:[{from:5,to:999,source:'route'}]},true),/assumed/,'refused, never silently dropped');
});

test('a fill never runs across the gap itself, a pause, or an earlier guess',()=>{
  // Hairpins: the track passes near A before the pause and near B after it; the only real path between them is the gap.
  const line=(n,lat,t0)=>Array.from({length:n},(_,i)=>({lat,lng:-119+i*.001,time:new Date(Date.UTC(2026,10,1,10,t0+i)).toISOString()}));
  const first=line(10,37,0),back=line(10,37.0005,30),second=back.map((p,i)=>({...back[back.length-1-i],time:p.time}));
  const h=validateDocument({name:'Hairpin',points:[...first,...second],checkpoints:[],startedAt:first[0].time,endedAt:second.at(-1).time,pauses:[{from:first.at(-1).time,to:second[0].time}],source:'ios'},true);
  const g=gapEnds(h,0),A=h.points[g.a],B=h.points[g.b];
  assert.equal(pathAlong(h,A,B,{skip:[A,B]}),null,'no recorded segment holds both ends: nothing to copy');
  // An earlier hike's drive while paused is not a path.
  const drive=validateDocument({name:'Drive',points:[A,{...A,lat:37.1,time:A.time.replace('10:','11:')},B].map((p,i)=>({...p,time:new Date(Date.UTC(2026,9,1,10,i)).toISOString()})),checkpoints:[],startedAt:new Date(Date.UTC(2026,9,1,10,0)).toISOString(),endedAt:new Date(Date.UTC(2026,9,1,10,2)).toISOString(),pauses:[{from:new Date(Date.UTC(2026,9,1,10,0,30)).toISOString(),to:new Date(Date.UTC(2026,9,1,10,1,30)).toISOString()}],source:'ios'},true);
  assert.equal(pathAlong(drive,A,B),null);
  // A filled stretch is not recorded: it is left out of the hike's recorded segments.
  const filled=validateDocument(fillGap(h,0,[A,B],'straight'),true);
  assert.equal(recordedSegments(filled).length,2);assert.equal(pathAlong(filled,A,B),null,'an earlier guess is not evidence');
});

test('back-to-back pauses are one gap: listed once, filled once, and the dotted marking survives a second fill',()=>{
  const at=(i,lng)=>({lat:37,lng,time:new Date(Date.UTC(2026,10,1,10,i)).toISOString()});
  const pts=[at(0,-119),at(1,-118.999),at(10,-118.99),at(11,-118.989)];
  const h=validateDocument({name:'Twice',points:pts,checkpoints:[],startedAt:pts[0].time,endedAt:pts.at(-1).time,
    pauses:[{from:pts[1].time,to:new Date(Date.UTC(2026,10,1,10,5)).toISOString()},{from:new Date(Date.UTC(2026,10,1,10,6)).toISOString(),to:pts[2].time}],source:'browser'},true);
  assert.equal(forgottenResumes(h).length,1);
  const mid=Array.from({length:5},(_,k)=>({lat:37,lng:-118.999+(k+1)*.0015}));
  const once=validateDocument(fillGap(h,0,[pts[1],...mid,pts[2]],'trails'),true);
  assert.equal(once.pauses,undefined,'both pauses inside the filled span are gone');assert.equal(once.assumed.length,1);
  assert.equal(forgottenResumes(once).length,0);
});

test('a trim keeps the step counter distance of whole pauses and drops it from clipped ones',()=>{
  const h=hike(),kept=trimActivity(h,1,h.points.length-1);
  assert.equal(kept.pauses[0].walked,1600);
  const g=gapEnds(h,0),clipped=trimActivity(h,0,g.a+0);assert.equal(clipped.pauses,undefined,'the pause is cut away entirely');
});

test('recorded fixes are never replaced or treated as walked while paused; trims never end on a guess',()=>{
  const at=(i,lng)=>({lat:37,lng,time:new Date(Date.UTC(2026,10,1,10,i)).toISOString()});
  // A watch kept logging during the pause: those fixes are real, so there is no gap to fill.
  const logged=[at(0,-119),at(1,-118.999),at(3,-118.995),at(6,-118.99),at(7,-118.989)];
  const h=validateDocument({name:'Logged',points:logged,checkpoints:[],startedAt:logged[0].time,endedAt:logged.at(-1).time,pauses:[{from:logged[1].time,to:logged[3].time}],source:'healthkit'},true);
  assert.equal(gapEnds(h,0),null);assert.equal(forgottenResumes(h).length,0);
  assert.ok(recordedSegments(h).every(seg=>!seg.includes(h.points[2])),'the fix logged while paused is not a walked point');
  // Back-to-back pauses in one gap: their step distances add up.
  const pts=[at(0,-119),at(1,-118.999),at(10,-118.99),at(11,-118.989)];
  const two=validateDocument({name:'Two',points:pts,checkpoints:[],startedAt:pts[0].time,endedAt:pts.at(-1).time,source:'browser',
    pauses:[{from:pts[1].time,to:new Date(Date.UTC(2026,10,1,10,5)).toISOString(),walked:400},{from:new Date(Date.UTC(2026,10,1,10,6)).toISOString(),to:pts[2].time,walked:500}]},true);
  assert.equal(forgottenResumes(two)[0].walked,900);
  // A trim inside a filled stretch moves to its real end.
  const mid=Array.from({length:4},(_,k)=>({lat:37,lng:-118.999+(k+1)*.0018}));
  const filled=validateDocument(fillGap(two,0,[pts[1],...mid,pts[2]],'trails'),true),r=filled.assumed[0];
  const cut=trimActivity(filled,r.from+2,filled.points.length-1);
  assert.equal(cut.points[0],filled.points[r.to],'the kept track starts at the real point after the guess');assert.equal(cut.assumed,undefined);
});

test('brief GPS drop-outs (90 s, 250 m at most) are blips; longer ones are not',async()=>{
  const {gpsBlips}=await import('../public/bridge.js');
  const at=(sec,lng)=>({lat:37,lng,time:new Date(Date.UTC(2026,10,1,10,0,sec)).toISOString()});
  const pts=[at(0,-119),at(10,-119.0001),at(40,-119.0006),at(50,-119.0007),at(400,-119.004),at(410,-119.0041)];
  const doc=validateDocument({name:'Blips',points:pts,checkpoints:[],startedAt:pts[0].time,endedAt:pts.at(-1).time,source:'healthkit',
    pauses:[{from:pts[1].time,to:pts[2].time},{from:pts[3].time,to:pts[4].time}]},true);
  assert.deepEqual(gpsBlips(doc).map(g=>g.i),[0],'30 s and ~45 m is a blip; 350 s is a long drop');
});
