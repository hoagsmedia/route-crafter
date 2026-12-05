import {test} from 'node:test';
import assert from 'node:assert/strict';
import {classify,catchUp,clockOffset,toLocal,pauseStart,resumeEnd,positionGate,vitalsFrom,initials,hikeElapsed,behindLead,alongRoute,vitalsFresh,joinToken,joinPauseAt,groupMayResume,signalBaseline,clusterPoints,spiderOffsets,separationAlerts,separationOf,autoSweep,countdownChoice,nextSunset,nextClockTime,reachability,positionsUnverified,memberRecorder,clearMatches,fixAge,applyAck,seenBy,recorderReport,sameIncident,sendableFixAt,replaySteps,insertInterval,pendingLeave,LEAVE_KEY,putLeave,dropLeave,readLeaves,signalOrder,classifySignal,SOS_ENABLED,positionOrder,senderPhase} from '../public/live-group-core.js';
import {qrMatrix,qrCodewords,rsDivisor,rsRemainder,formatBits,functionModules,dataOrder,maskAt} from '../public/qr.js';
import {trackSegments,trackDistance,walkedSegments,activityStats,distance} from '../public/geo.js';
import {playbackTimeline} from '../public/playback.js';
import {recordedSegments} from '../public/bridge.js';
import {pointMenuRow} from '../public/point-menu.js';

// ---- commands in seq order ----
test('commands apply once, in seq order; a gap asks for a refetch',()=>{
  assert.equal(classify(3,{seq:4}),'apply');
  assert.equal(classify(3,{seq:3}),'drop');
  assert.equal(classify(3,{seq:1}),'drop');
  assert.equal(classify(3,{seq:6}),'gap');
  assert.equal(classify(3,{}),'drop');
  const hike={seq:7,events:[{seq:7,type:'resume'},{seq:5,type:'resume'},{seq:6,type:'pause'},{seq:4,type:'pause'},{seq:6,type:'pause'}]};
  assert.deepEqual(catchUp(4,hike).map(e=>e.seq),[5,6,7],'later ones only, sorted, each once');
  assert.deepEqual(catchUp(7,hike),[]);
  // Applying a stream of duplicates and a late echo leaves each seq applied once.
  let applied=0;const done=[];
  for(const c of [{seq:1},{seq:2},{seq:2},{seq:1},{seq:3}]){if(classify(applied,c)==='apply'){applied=c.seq;done.push(c.seq);}}
  assert.deepEqual(done,[1,2,3]);
});

// ---- joining ----
test('a group already paused when you join pauses you from the join, not from its earlier pause time',()=>{
  const joined=Date.parse('2026-11-23T10:30:00Z');
  assert.equal(joinPauseAt(joined-20*60000,joined),joined,'what was walked before joining stays walked');
  assert.equal(joinPauseAt(joined+2000,joined),joined+2000);
  assert.equal(joinPauseAt(NaN,joined),joined);
  // ...and pauseStart then clips it as usual (never in the future).
  assert.equal(pauseStart(joinPauseAt(joined-60000,joined),{startedAt:new Date(joined-3600000).toISOString(),pauses:[],now:joined}),joined);
});
test('a group resume ends only a pause the group started',()=>{
  assert.ok(groupMayResume({from:'2026-11-23T10:00:00Z',group:true}));
  assert.ok(!groupMayResume({from:'2026-11-23T10:00:00Z'}),'the hiker’s own pause stays');
  assert.ok(!groupMayResume({from:'2026-11-23T10:00:00Z',to:'2026-11-23T10:05:00Z',group:true}),'already over');
  assert.ok(!groupMayResume(undefined));
});
test('join codes: a bare token, or a join link from this server only',()=>{
  const tok='ab'.repeat(32),origin='https://trails.example.org';
  assert.equal(joinToken(tok,origin),tok);
  assert.equal(joinToken(`  ${tok}\n`,origin),tok);
  assert.equal(joinToken(`${origin}/#group-join=${tok}`,origin),tok);
  assert.equal(joinToken(`https://evil.example/#group-join=${tok}`,origin),null,'another origin is refused');
  assert.equal(joinToken(`http://trails.example.org/#group-join=${tok}`,origin),null,'another scheme is another origin');
  assert.equal(joinToken(`${origin}/#group-join=${tok}x`,origin),null);
  assert.equal(joinToken(`${origin}/?t=${tok}`,origin),null);
  assert.equal(joinToken('AB'.repeat(32),origin),null);
  assert.equal(joinToken('',origin),null);assert.equal(joinToken(null,origin),null);
});

// ---- pause maths on this device's clock ----
test('a group pause starts at the server time, clipped to the hike and earlier pauses, never in the future',()=>{
  const t=Date.parse('2026-11-23T10:00:00Z'),iso=ms=>new Date(ms).toISOString();
  const offset=clockOffset(t+30000,t);// the server clock runs 30 s ahead of this phone
  assert.equal(offset,30000);assert.equal(toLocal(t+90000,offset),t+60000);
  const rec={startedAt:iso(t),pauses:[{from:iso(t+60000),to:iso(t+120000)}]};
  const now=t+600000;
  assert.equal(pauseStart(t+300000,{...rec,now}),t+300000,'a late pause keeps its server time: fixes since are paused');
  assert.equal(pauseStart(t-5000,{...rec,pauses:[],now}),t,'never before the recording began');
  assert.equal(pauseStart(t+90000,{...rec,now}),t+120000,'never inside an earlier pause');
  assert.equal(pauseStart(now+5000,{...rec,now}),now,'never in the future');
  assert.equal(pauseStart(NaN,{...rec,now}),now);
  assert.equal(resumeEnd(t+400000,{from:iso(t+300000),now}),t+400000);
  assert.equal(resumeEnd(t+200000,{from:iso(t+300000),now}),t+300000,'never before the pause began');
  assert.equal(resumeEnd(now+1,{from:iso(t+300000),now}),now);
});

test('a group pause that arrived late keeps its points but does not count them as walked',()=>{
  const t=Date.parse('2026-11-23T10:00:00Z'),at=s=>new Date(t+s*1000).toISOString();
  // Walk north 0-60 s; the group paused at 30 s but this phone heard at 60 s; resumed at 120 s.
  const points=[0,15,30,45,60,130,145].map((s,i)=>({lat:37.7+i*0.0005,lng:-119.6,time:at(s)}));
  const pauses=[{from:at(30),to:at(120)}];
  assert.equal(trackSegments(points,pauses).flat().length,points.length,'no point is lost');
  const walked=distance(points.slice(0,3))+distance(points.slice(5));
  assert.ok(Math.abs(trackDistance(points,pauses)-walked)<1e-6);
  assert.deepEqual(walkedSegments(points,pauses).map(s=>s.length),[3,2]);
  assert.deepEqual(recordedSegments({points,pauses}).map(s=>s.length),[3,2]);
  // An open pause (still paused) covers everything after it began.
  assert.ok(Math.abs(trackDistance(points.slice(0,5),[{from:at(30)}])-distance(points.slice(0,3)))<1e-6);
});

// ---- trackSegments: a pause's end starts a segment, inner fixes are not walked ----
test('trackSegments: unchanged without pauses, or for a pause with no fixes inside it',()=>{
  const at=min=>new Date(Date.UTC(2026,10,14,8,0)+min*60000).toISOString();
  const points=[0,1,2,10,11,12].map((m,i)=>({lat:37.70+i*0.001,lng:-119.6,time:at(m),altitude:100+i*5}));
  assert.deepEqual(trackSegments(points,[]),[points]);
  assert.deepEqual(trackSegments(points,undefined),[points]);
  assert.equal(trackDistance(points,[]),distance(points));
  const pauses=[{from:at(2.5),to:at(9.5)}];
  assert.deepEqual(trackSegments(points,pauses).map(s=>s.length),[3,3]);
  assert.equal(trackDistance(points,pauses),distance(points.slice(0,3))+distance(points.slice(3)));
  // A pause ending exactly on a fix: that fix is walked again (it is not strictly inside).
  assert.deepEqual(trackSegments(points,[{from:at(2.5),to:at(10)}]).map(s=>s.length),[3,3]);
  // Fixes inside a pause make a segment of their own and leave distance, climb and playback alone.
  const inner=[...points.slice(0,3),{lat:38,lng:-119,time:at(5),altitude:900},...points.slice(3)];
  assert.deepEqual(trackSegments(inner,pauses).map(s=>s.length),[3,1,3]);
  assert.equal(trackDistance(inner,pauses),trackDistance(points,pauses));
  const end=at(12);
  assert.equal(activityStats({points:inner,pauses,startedAt:at(0),endedAt:end}).climb,activityStats({points,pauses,startedAt:at(0),endedAt:end}).climb);
  const a=playbackTimeline(inner,pauses),b=playbackTimeline(points,pauses);
  assert.equal(a.length,b.length);assert.equal(a.total,b.total);assert.equal(a.times.length,inner.length);
});

// ---- positions ----
test('positions go at most every 5 s; a refused one is dropped, not retried early',()=>{
  const g=positionGate(5000);let sent=[];
  const tryPost=(now,refused=false)=>{if(!g.ready(now))return;g.sent(now);if(!refused)sent.push(now);};
  tryPost(0);tryPost(1000);tryPost(4999);tryPost(5000,true);tryPost(6000);tryPost(9999);tryPost(10000);
  assert.deepEqual(sent,[0,10000]);
  g.reset();assert.ok(g.ready(10001));
});
test('vitals carry only what is known, in the API units and ranges',()=>{
  assert.deepEqual(vitalsFrom({distance:1234.4,elevation:2500.6,movingMs:15*60000}),{distance:1234,elevation:2501,pace:729});
  assert.deepEqual(vitalsFrom({distance:30,movingMs:60000}),{distance:30},'no pace before 50 m');
  assert.deepEqual(vitalsFrom({distance:2000,elevation:null,pace:600,heartRate:null}),{distance:2000,pace:600});
  assert.deepEqual(vitalsFrom({distance:-1,elevation:20000,heartRate:300}),{});
  assert.deepEqual(vitalsFrom(),{});
});

// ---- people ----
test('initials, vitals freshness and the group clock',()=>{
  assert.equal(initials('Jesse Hall'),'JH');assert.equal(initials('alex'),'AL');assert.equal(initials('mr@example.com'),'MR');assert.equal(initials(''),'?');
  const now=1e7;
  assert.ok(vitalsFresh({vitals:{pace:600},vitalsAt:now-60000},now));
  assert.ok(!vitalsFresh({vitals:{pace:600},vitalsAt:now-3*60000},now));
  assert.equal(hikeElapsed({state:'running',startedAt:now-600000,pausedMs:60000},now),540000);
  assert.equal(hikeElapsed({state:'paused',startedAt:now-600000,pausedAt:now-100000,pausedMs:0},now),500000);
  assert.equal(hikeElapsed({state:'idle',startedAt:null},now),0);
});
test('behind the lead: along the route when both are on it, else in a straight line',()=>{
  const route=[0,1,2,3,4].map(i=>({lat:37.70+i*0.01,lng:-119.6}));// ~4.4 km north
  const me={lat:37.71,lng:-119.6},lead={lat:37.73,lng:-119.6};
  const b=behindLead(route,me,lead);assert.ok(b.along);assert.ok(Math.abs(b.metres-distance([me,lead]))<5);
  assert.ok(behindLead(route,lead,me).metres<0,'ahead is negative');
  // A switchback: along the route is longer than the straight line.
  const zig=[{lat:37.7,lng:-119.6},{lat:37.71,lng:-119.6},{lat:37.7,lng:-119.599}];
  const z=behindLead(zig,{lat:37.7,lng:-119.6},{lat:37.7,lng:-119.599});assert.ok(z.along&&z.metres>2000);
  const off=behindLead(route,{lat:37.71,lng:-119.5},lead);assert.equal(off.along,false);
  assert.equal(behindLead(null,me,lead).along,false);
  assert.ok(alongRoute(route,{lat:37.705,lng:-119.6}).off<1);
});

// ---- QR encoder: a known Reed–Solomon vector, the format bits, and a full decode ----
test('Reed–Solomon error correction matches the published 1-M example',()=>{
  // "HELLO WORLD", version 1-M (thonky.com QR tutorial): data codewords and their 10 error-correction codewords.
  const data=[32,91,11,120,209,114,220,77,67,64,236,17,236,17,236,17];
  assert.deepEqual(rsRemainder(data,rsDivisor(10)),[196,35,39,119,235,215,231,226,93,23]);
  assert.equal(formatBits(0),0b101010000010010,'level M, mask 0');
});
// An independent GF(256) for checking syndromes.
const EXP=[],LOG=[];{let x=1;for(let i=0;i<255;i++){EXP[i]=x;LOG[x]=i;x<<=1;if(x&256)x^=0x11d;}}
const gmul=(a,b)=>a&&b?EXP[(LOG[a]+LOG[b])%255]:0;
const syndromesZero=(block,ec)=>{for(let i=0;i<ec;i++){let s=0;for(const c of block)s=gmul(s,EXP[i])^c;if(s)return false;}return true;};
function decode(m){
  const size=m.length,v=(size-17)/4,isF=functionModules(v),read=(x,y)=>m[y][x]?1:0;
  let bits=0;const put=(x,y,i)=>{bits|=read(x,y)<<i;};
  for(let i=0;i<=5;i++)put(8,i,i);put(8,7,6);put(8,8,7);put(7,8,8);for(let i=9;i<15;i++)put(14-i,8,i);
  const mask=[...Array(8).keys()].find(k=>formatBits(k)===bits);assert.notEqual(mask,undefined,'format bits are a level-M pattern');
  const raw=dataOrder(v,isF).map(([x,y])=>read(x,y)^(maskAt(mask,x,y)?1:0)),cw=[];
  const total=Math.floor(raw.length/8);
  for(let i=0;i<total;i++)cw.push(raw.slice(i*8,i*8+8).reduce((a,b)=>a<<1|b,0));
  // De-interleave: nb blocks, the short ones first.
  const B=[1,1,1,1,2,2,4,4,4,5,5][v],E=[0,10,16,26,18,24,16,18,22,22,26][v],short=B-total%B,shortLen=Math.floor(total/B);
  const blocks=Array.from({length:B},(_,j)=>new Array(shortLen+(j<short?0:1)));let k=0;
  for(let i=0;i<=shortLen;i++)for(let j=0;j<B;j++){const len=blocks[j].length,dataLen=len-E;
    if(i<dataLen)blocks[j][i]=cw[k++];}
  for(let i=0;i<E;i++)for(let j=0;j<B;j++){const len=blocks[j].length;blocks[j][len-E+i]=cw[k++];}
  for(const b of blocks)assert.ok(syndromesZero(b,E),'every block is a valid Reed–Solomon codeword');
  const data=blocks.flatMap(b=>b.slice(0,b.length-E)),bs=data.flatMap(b=>[7,6,5,4,3,2,1,0].map(i=>(b>>i)&1));
  const take=n=>{const x=bs.splice(0,n).reduce((a,b)=>a<<1|b,0);return x;};
  assert.equal(take(4),4,'byte mode');const len=take(v<10?8:16),out=[];for(let i=0;i<len;i++)out.push(take(8));
  return {version:v,text:new TextDecoder().decode(new Uint8Array(out))};
}
test('QR codes decode back to the join link, from version 1 to 10',()=>{
  const link='https://trails.example.org/#group-join='+'0123456789abcdef'.repeat(4);
  for(const [text,version] of [['hi',1],['héllo wörld ünïcode',2],['q'.repeat(60),4],[link,6],['https://home-server.example.ts.net:8446/#group-join='+'f'.repeat(64),7],['Z'.repeat(200),10]]){
    const m=qrMatrix(text);assert.equal(m.length,version*4+17);const d=decode(m);assert.equal(d.version,version);assert.equal(d.text,text);}
  assert.throws(()=>qrMatrix('x'.repeat(300)),/Too long/);
  // Finder patterns in three corners.
  const m=qrMatrix(link),n=m.length;for(const [x,y] of [[0,0],[n-7,0],[0,n-7]]){assert.ok(m[y][x]&&m[y+6][x+6]&&m[y+3][x+3]&&!m[y+1][x+1]);}
});

// ---- batch 2: guide and safety ----
test('signals: a hello sets the baseline (even lower, after a restart); other snapshots only move it forward',()=>{
  assert.equal(signalBaseline(7,2,true),2,'the server restarted: its counter began again');
  assert.equal(signalBaseline(7,9,false),9);
  assert.equal(signalBaseline(7,7,false),7);
  assert.equal(signalBaseline(7,5,false),null,'an older snapshot keeps the newer regroup and SOS');
  assert.equal(signalBaseline(0,undefined,true),0);
  // Then each signal applies once, in order; a gap refetches.
  let seq=signalBaseline(4,2,true);const done=[];
  for(const s of [{seq:1},{seq:2},{seq:3},{seq:3},{seq:5}]){const c=classify(seq,s);if(c==='apply'){seq=s.seq;done.push(s.seq);}else if(c==='gap')done.push('gap');}
  assert.deepEqual(done,[3,'gap']);
});
test('pucks within 25 px share a bubble; an SOS never hides in one; spread offsets are 44 px targets apart',()=>{
  const c=clusterPoints([{id:'a',x:0,y:0},{id:'b',x:20,y:0},{id:'c',x:24,y:7},{id:'d',x:100,y:100},{id:'e',x:10,y:10,alone:true}],25);
  assert.deepEqual(c.map(x=>x.ids),[['a','b','c'],['d'],['e']]);
  assert.ok(Math.abs(c[0].x-44/3)<1e-9&&Math.abs(c[0].y-7/3)<1e-9,'the bubble sits in the middle');
  assert.deepEqual(clusterPoints([{id:'a',x:0,y:0},{id:'b',x:26,y:0}],25).map(x=>x.ids),[['a'],['b']],'26 px apart: two pucks');
  assert.deepEqual(clusterPoints([],25),[]);
  for(const n of [2,3,8]){const o=spiderOffsets(n);assert.equal(o.length,n);
    for(let i=0;i<n;i++)for(let j=i+1;j<n;j++)assert.ok(Math.hypot(o[i].dx-o[j].dx,o[i].dy-o[j].dy)>=44,`${n}: ${i} and ${j} far enough apart`);}
  assert.deepEqual(spiderOffsets(2)[0],{dx:0,dy:-40},'the first one goes on top');
});
test('separation: surely over the threshold behind the lead, along the route, at most once per member per 5 min',()=>{
  const route=[0,1,2,3,4].map(i=>({lat:37.70+i*0.01,lng:-119.6})),seen=1e9,at=(lat,accuracy=10)=>({lat,lng:-119.6,accuracy});
  const members=[{login:'lead',name:'Lead',lastSeen:seen,position:at(37.74)},{login:'a',name:'Alex',lastSeen:seen,position:at(37.737)},
    {login:'b',name:'Bo',lastSeen:seen,position:at(37.70)},{login:'c',name:'Cy',lastSeen:null,position:null},{login:'d',name:'Di',lastSeen:seen,position:at(37.70)},
    {login:'e',name:'Ed',lastSeen:seen,position:at(37.70,150)},{login:'f',name:'Flo',lastSeen:seen,position:{lat:37.70,lng:-119.6}}];
  const last=new Map(),t=1e9,run=now=>separationAlerts({members,lead:'lead',route,threshold:500,now,last,skip:m=>m.login==='d'});
  const first=run(t);assert.deepEqual(first.map(a=>a.login),['b'],'Alex ~330 m; Bo ~4.4 km; Cy never seen; Di stale; Ed and Flo: fix too rough or unknown');
  assert.equal(first[0].accuracy,20,'both fixes’ accuracy');
  assert.deepEqual(separationOf(route,members[4+1],members[0]),{known:false,why:'location too rough'});
  assert.deepEqual(separationOf(route,members[3],members[0]),{known:false,why:'never seen'});
  // Within the fixes' accuracy of the threshold: not yet an alert.
  const near=[members[0],{login:'g',name:'Gus',lastSeen:seen,position:at(37.7350,60)}],g=separationOf(route,near[1],near[0]);
  assert.ok(g.known&&g.metres>500&&g.sure<500);assert.deepEqual(separationAlerts({members:near,lead:'lead',route,threshold:500,now:t,last:new Map()}),[]);
  assert.ok(first[0].along&&first[0].metres>4000);
  assert.deepEqual(run(t+60000),[],'not again within 5 min');
  assert.deepEqual(run(t+5*60000).map(a=>a.login),['b'],'again after 5 min');
  assert.deepEqual(separationAlerts({members,lead:'nobody',route,threshold:500,now:t,last:new Map()}),[],'no lead position: no alert');
  assert.equal(autoSweep(members,route,'lead'),'b','auto sweep: last along the route (first of the tied)');
  assert.equal(autoSweep(members,route,'c'),null);
});
test('countdown chip: turnaround or sunset, whichever is first; amber under 30 min, red under 10, then past',()=>{
  const now=1e12,min=60000;
  assert.equal(countdownChoice({turnaround:NaN,sunset:NaN,now}),null);
  assert.deepEqual(countdownChoice({turnaround:now+90*min,sunset:now+60*min,now}),{kind:'sunset',at:now+60*min,left:60*min,level:'ok'});
  assert.equal(countdownChoice({turnaround:now+20*min,sunset:now+60*min,now}).kind,'turnaround');
  assert.equal(countdownChoice({turnaround:now+20*min,sunset:NaN,now}).level,'amber');
  assert.equal(countdownChoice({turnaround:now+9*min,sunset:NaN,now}).level,'red');
  assert.equal(countdownChoice({turnaround:now-min,sunset:now+30*min,now}).level,'past','a turnaround already passed stays red until cleared');
  assert.equal(countdownChoice({turnaround:NaN,sunset:now+4*60*min,now}),null,'sunset only within 3 h');
  assert.equal(countdownChoice({turnaround:NaN,sunset:now-min,now}),null);
});
test('sunset matches SunCalc; the turnaround time is the next hh:mm within 24 h',async()=>{
  const SunCalc=(await import('suncalc')).default;
  for(const [lat,lng,iso] of [[36.58,-118.29,'2026-11-23T20:00:00Z'],[47.6,-122.3,'2026-06-21T18:00:00Z'],[-33.9,18.4,'2026-01-10T08:00:00Z']]){
    const now=Date.parse(iso),ref=SunCalc.getTimes(new Date(now),lat,lng).sunset.getTime();
    assert.ok(Math.abs(nextSunset(now,lat,lng)-ref)<1000);}
  const late=Date.parse('2026-11-24T04:00:00Z');assert.ok(nextSunset(late,36.58,-118.29)>late,'after sunset: the next day’s');
  assert.ok(Number.isNaN(nextSunset(Date.parse('2026-06-21T12:00:00Z'),80,0)),'midnight sun');
  const now=new Date(2026,10,23,10,0).getTime();
  assert.equal(nextClockTime('14:30',now),new Date(2026,10,23,14,30).getTime());
  assert.equal(nextClockTime('09:00',now),new Date(2026,10,24,9,0).getTime(),'already past today: tomorrow');
  assert.equal(nextClockTime('10:00',now),new Date(2026,10,24,10,0).getTime());
  assert.equal(nextClockTime('25:00',now),null);assert.equal(nextClockTime('',now),null);
});
test('offline footer: reachable count, oldest sync, and positions unverified',()=>{
  const now=1e9,m=(login,age)=>({login,lastSeen:age==null?null:now-age});
  const r=reachability([m('me',0),m('a',10000),m('b',200000),m('c',null)],'me',now,120000);
  assert.deepEqual(r,{reachable:1,total:3,stale:['b'],oldest:200000});
  assert.ok(!positionsUnverified({streamDown:false,reach:r}),'one of two quiet is not most');
  assert.ok(positionsUnverified({streamDown:true,reach:r}),'the stream is down');
  assert.ok(positionsUnverified({streamDown:false,reach:reachability([m('a',300000),m('b',200000),m('c',1000)],'me',now)}),'two of three quiet');
  assert.ok(!positionsUnverified({streamDown:false,reach:reachability([m('c',null)],'me',now)}));
});

test('member recorder: as reported, else unconfirmed (never guessed from the group); clears bind to a seq; fix age',()=>{
  const now=1e9;
  assert.equal(memberRecorder({lastSeen:now-1000},now),'unconfirmed','a recent position is not proof of recording');
  assert.equal(memberRecorder({lastSeen:now-1000,recorder:'running'},now),'recording');
  assert.equal(memberRecorder({lastSeen:now-1000,recorder:'paused'},now),'paused');
  assert.equal(memberRecorder({lastSeen:now-1000,recorder:'idle'},now),'idle');
  assert.equal(memberRecorder({lastSeen:now-3*60000,recorder:'running'},now),'stale');
  assert.equal(memberRecorder({lastSeen:null},now),'unconfirmed');
  assert.ok(clearMatches({seq:4},{type:'sos-clear',cleared:4}));
  assert.ok(!clearMatches({seq:6},{type:'sos-clear',cleared:4}),'a late clear never removes a newer SOS');
  assert.ok(clearMatches({seq:6},{type:'sos-clear'}),'an older server without cleared');
  assert.ok(!clearMatches(null,{cleared:4}));
  assert.equal(fixAge(now-3*60000,now),'location 3 min old');
  assert.equal(fixAge(now-20000,now),'location under a minute old');
  assert.equal(fixAge(null,now),'last known position (time unknown)');
});

test('SOS acknowledgements bind to that SOS, once per person; positions report this recorder’s state',()=>{
  const sos={seq:7,login:'jo',ackedBy:[]};
  assert.equal(seenBy(sos),'Not seen by anyone yet.');
  assert.ok(applyAck(sos,{type:'sos-ack',login:'jo',sos:7,ackedBy:'al',ackedByName:'Alex'}));
  assert.ok(!applyAck(sos,{type:'sos-ack',login:'jo',sos:7,ackedBy:'al',ackedByName:'Alex'}),'once each');
  assert.ok(!applyAck(sos,{type:'sos-ack',login:'jo',sos:6,ackedBy:'bo',ackedByName:'Bo'}),'an ack for an older SOS is not this one’s');
  assert.ok(applyAck(sos,{type:'sos-ack',login:'jo',sos:7,ackedBy:'bo',ackedByName:'Bo'}));
  assert.equal(seenBy(sos),'Seen by Alex, Bo.');
  assert.ok(!applyAck(null,{sos:7,ackedBy:'al'}));
  const fromSnapshot={seq:3};assert.ok(applyAck(fromSnapshot,{sos:3,ackedBy:'al'}));assert.deepEqual(fromSnapshot.ackedBy,[{login:'al',name:'al'}]);
  assert.equal(recorderReport('running'),'running');assert.equal(recorderReport('paused'),'paused');
  assert.equal(recorderReport('busy'),'idle','stopped and saving: not recording');assert.equal(recorderReport('idle'),'idle');
  assert.equal(memberRecorder({lastSeen:1e9,recorder:'paused'},1e9+1000),'paused','shown as reported');
});

// ---- batch 2 review fixes ----
test('the map point menu opens with no route to edit and nothing added (regression: the row was 0)',()=>{
  const fake=()=>({kids:[],append(...k){this.kids.push(...k);}});
  assert.equal(pointMenuRow([null],fake),null,'no waypoint action, no regroup: no row, and nothing throws');
  assert.equal(pointMenuRow([],fake),null);
  assert.deepEqual(pointMenuRow([null,'regroup'],fake).kids,['regroup']);
  assert.deepEqual(pointMenuRow(['waypoint','regroup'],fake).kids,['waypoint','regroup']);
});
test('clears and acks name the incident id (seq on an older server); a fix time is only ever the fix’s own',()=>{
  const sos={id:'a'.repeat(32),seq:3,ackedBy:[]};
  assert.ok(sameIncident(sos,'a'.repeat(32),99),'the id decides: seq starts again after a restart');
  assert.ok(!sameIncident(sos,'b'.repeat(32),3),'same seq, another incident');
  assert.ok(sameIncident({seq:3},undefined,3));assert.ok(!sameIncident({seq:3},undefined,4));
  assert.ok(!clearMatches(sos,{id:'b'.repeat(32),cleared:3}));assert.ok(clearMatches(sos,{id:'a'.repeat(32),cleared:1}));
  assert.ok(!applyAck(sos,{id:'b'.repeat(32),sos:3,ackedBy:'al'}));assert.ok(applyAck(sos,{id:'a'.repeat(32),sos:3,ackedBy:'al'}));
  const now=1e12;
  assert.equal(sendableFixAt(now-60000,now),now-60000);
  assert.equal(sendableFixAt(now-9.5*60000,now),null,'too old: sent without fixAt (last known position, time unknown)');
  assert.equal(sendableFixAt(null,now),null,'no time: none is made up');
  assert.equal(sendableFixAt(now+5000,now),now,'never in the future');
});
test('missed pause and resume replay as one completed interval, added to the pauses as it was',()=>{
  const c=(seq,type,at)=>({seq,type,at});
  assert.deepEqual(replaySteps([c(4,'resume',10),c(5,'pause',20),c(6,'resume',30),c(7,'pause',40)]).map(s=>s.command?s.command.seq:[s.interval.from,s.interval.to,s.interval.seq]),
    [4,[20,30,6],7],'a lone resume and a trailing pause stay commands');
  assert.deepEqual(replaySteps([]),[]);
  const T=s=>new Date(Date.parse('2026-11-23T10:00:00Z')+s*60000).toISOString(),ms=s=>Date.parse(T(s));
  const start=T(0),now=ms(120);
  assert.deepEqual(insertInterval([],{from:ms(10),to:ms(20)},{startedAt:start,now}),[{from:T(10),to:T(20)}]);
  assert.deepEqual(insertInterval([],{from:ms(-10),to:ms(5)},{startedAt:start,now}),[{from:T(0),to:T(5)}],'clipped to the recording');
  assert.deepEqual(insertInterval([{from:T(12),to:T(15)}],{from:ms(10),to:ms(20)},{startedAt:start,now}),[{from:T(10),to:T(12)},{from:T(12),to:T(15)},{from:T(15),to:T(20)}],'around a pause already there');
  assert.deepEqual(insertInterval([{from:T(50),group:true}],{from:ms(10),to:ms(20)},{startedAt:start,now}),[{from:T(10),to:T(20)},{from:T(50),group:true}],'an open pause stays last');
  assert.deepEqual(insertInterval([{from:T(5)}],{from:ms(10),to:ms(20)},{startedAt:start,now}),[{from:T(5)}],'inside an open pause: nothing to add');
  assert.deepEqual(insertInterval([],{from:ms(100),to:ms(200)},{startedAt:start,now}),[{from:T(100),to:T(120)}],'never past now');
});
test('pending leaves: one per (origin, login), only for a known login; older entries migrate or are dropped unsent',()=>{
  const store=new Map(),storage={getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,String(v)),removeItem:k=>store.delete(k)};
  assert.equal(pendingLeave(storage,'https://a','jo'),null);
  assert.ok(putLeave(storage,'https://a','jo','g1'));assert.ok(putLeave(storage,'https://a','al','g2'));
  assert.equal(pendingLeave(storage,'https://a','jo').id,'g1');assert.equal(pendingLeave(storage,'https://a','al').id,'g2','each account keeps its own');
  assert.equal(pendingLeave(storage,'https://b','jo'),null,'another server');
  assert.ok(!putLeave(storage,'https://a','','g3'),'never stored for an empty login');assert.equal(pendingLeave(storage,'https://a',''),null,'nor read');
  dropLeave(storage,'https://a','jo','other');assert.equal(pendingLeave(storage,'https://a','jo').id,'g1','another group’s drop leaves it');
  dropLeave(storage,'https://a','jo','g1');assert.equal(pendingLeave(storage,'https://a','jo'),null);assert.equal(pendingLeave(storage,'https://a','al').id,'g2');
  // f0e3b3b's single slot with a login moves over; b72c1f4's without one is dropped, never sent.
  store.set(LEAVE_KEY,JSON.stringify({id:'g4',login:'bo',origin:'https://a',at:1}));
  assert.equal(pendingLeave(storage,'https://a','bo').id,'g4');assert.ok(!store.has(LEAVE_KEY));
  store.set(LEAVE_KEY,JSON.stringify({id:'g5',origin:'https://a',at:1}));
  assert.equal(pendingLeave(storage,'https://a','bo').id,'g4');assert.ok(!store.has(LEAVE_KEY),'dropped');
  assert.ok(!Object.values(readLeaves(storage)).some(v=>v.id==='g5'));
  store.set(LEAVE_KEY,'{bad');assert.equal(pendingLeave(storage,'https://a','al').id,'g2');
});
test('a legacy leave survives storage filling up during migration and is retried on the next read',()=>{
  const store=new Map([[LEAVE_KEY,JSON.stringify({id:'g',login:'bo',origin:'https://a',at:1})]]);
  const storage={getItem:k=>store.get(k)??null,setItem(){throw Error('Quota exceeded');},removeItem:k=>store.delete(k)};
  assert.equal(pendingLeave(storage,'https://a','bo')?.id,'g');
  storage.setItem=(k,v)=>store.set(k,v);
  assert.equal(pendingLeave(storage,'https://a','bo')?.id,'g');assert.ok(!store.has(LEAVE_KEY));
  dropLeave(storage,'https://a','bo','g');assert.equal(pendingLeave(storage,'https://a','bo'),null);
});
test('signals order by (epoch, signalSeq): an older boot never overrides a newer one',()=>{
  assert.deepEqual(signalOrder({epoch:3,seq:9},{epoch:4,signalSeq:1},false),{epoch:4,seq:1},'a newer boot replaces everything');
  assert.equal(signalOrder({epoch:4,seq:1},{epoch:3,signalSeq:9},true),null,'a hello from the old boot too');
  assert.equal(signalOrder({epoch:4,seq:5},{epoch:4,signalSeq:3},false),null);
  assert.deepEqual(signalOrder({epoch:4,seq:5},{epoch:4,signalSeq:6},false),{epoch:4,seq:6});
  assert.deepEqual(signalOrder({epoch:null,seq:0},{epoch:2,signalSeq:7},true),{epoch:2,seq:7},'first snapshot');
  assert.deepEqual(signalOrder({epoch:null,seq:7},{signalSeq:2},true),{epoch:null,seq:2},'an older server: as before');
  assert.equal(classifySignal({epoch:4,seq:5},{epoch:3,seq:6}),'drop');
  assert.equal(classifySignal({epoch:4,seq:5},{epoch:5,seq:1}),'gap','a newer boot: refetch');
  assert.equal(classifySignal({epoch:4,seq:5},{epoch:4,seq:6}),'apply');
  assert.equal(classifySignal({epoch:4,seq:5},{epoch:4,seq:5}),'drop');
});
test('SOS sending is off in this build',()=>{assert.equal(SOS_ENABLED,false);});
test('next to an SOS marker, a shared position is latest, previous or just the last shared one',()=>{
  assert.equal(positionOrder(2000,1000),'latest');
  assert.equal(positionOrder(500,1000),'previous');
  assert.equal(positionOrder(null,1000),'shared');assert.equal(positionOrder(2000,null),'shared');assert.equal(positionOrder(1000,1000),'shared');
});
test('the sender’s own SOS follows the snapshot, by incident id',()=>{
  const id='a'.repeat(32),other='b'.repeat(32);
  assert.equal(senderPhase('received',id,{id}),'received');
  assert.equal(senderPhase('received',id,undefined),'cleared','no active SOS: "Your SOS was cleared", not "your group sees you"');
  assert.equal(senderPhase('received',id,{id:other}),'cleared','a different incident is not the one sent');
  assert.equal(senderPhase('checking',null,undefined),'cleared','a duplicate receipt after a clear');
  assert.equal(senderPhase('checking',null,{id}),'received');
  assert.equal(senderPhase('native',null,undefined),'native','still queued in the app');
  assert.equal(senderPhase('handing',null,{id}),'received');
  assert.equal(senderPhase('unconfirmed',null,undefined),'drop');
  assert.equal(senderPhase('waiting',null,undefined),'waiting');
});
