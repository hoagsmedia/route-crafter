import test from 'node:test';
import assert from 'node:assert/strict';
import {simplifyLine} from '../public/geo.js';

const metres=(a,b)=>Math.hypot((a.lat-b.lat)*110540,(a.lng-b.lng)*111320*Math.cos(a.lat*Math.PI/180));
// Distance from p to the nearest point of the simplified line.
const off=(p,line)=>Math.min(...line.slice(1).map((b,i)=>{const a=line[i],k=111320*Math.cos(a.lat*Math.PI/180),ax=a.lng*k,ay=a.lat*110540,bx=b.lng*k-ax,by=b.lat*110540-ay,px=p.lng*k-ax,py=p.lat*110540-ay,l=bx*bx+by*by,t=l?Math.max(0,Math.min(1,(px*bx+py*by)/l)):0;return Math.hypot(px-t*bx,py-t*by);}));

test('a simplified line keeps a sharp out-and-back corner instead of cutting across it', ()=>{
  // 900 m up to a corner and back down at an angle: keeping every n-th point would draw a straight chord past the corner.
  const pts=[];for(let i=0;i<=450;i++)pts.push({lat:32.95+i*0.00001,lng:-117.0+i*0.00001});for(let i=1;i<=450;i++)pts.push({lat:32.95+450*0.00001-i*0.000002,lng:-117.0+450*0.00001+i*0.00001});
  const out=simplifyLine(pts,6);
  assert.ok(out.length<pts.length/20,'drops most points');
  for(const p of pts)assert.ok(off(p,out)<=6.01,'every original point stays within the tolerance');
  assert.ok(out.some(p=>metres(p,pts[450])<1),'the corner itself is kept');
});
test('equal deviations split near the middle only when they exceed the tolerance', ()=>{
  const pts=Array.from({length:9},(_,i)=>({lng:i*.0001,lat:i>0&&i<8?6/110540:0}));
  assert.deepEqual(simplifyLine(pts,6),[pts[0],pts[8]]);
  assert.ok(simplifyLine(pts,5).includes(pts[4]));
});
test('50,000-point zigzags simplify in under half a second', ()=>{
  for(const repeated of [true,false]){
    const pts=Array.from({length:50000},(_,i)=>({lat:(i%2)*.0002,lng:(repeated?[0,1,3,2][i%4]:i)*.0001}));
    const start=performance.now(),out=simplifyLine(pts,6),ms=performance.now()-start;
    assert.ok(ms<500,`zigzag took ${ms.toFixed(0)} ms`);
    assert.equal(out.length,pts.length,'every turn exceeds the tolerance');
  }
});
test('short lines come back unchanged', ()=>{const two=[{lat:1,lng:1},{lat:1.001,lng:1}];assert.deepEqual(simplifyLine(two),two);});

import {laneRuns} from '../public/geo.js';
test('lanes: a loop whose way back shares a stretch marks only that stretch, on both passes', ()=>{
  // Out 400 m east, a 200 m square detour north and back south, then 400 m back west along the same street.
  const P=[],step=0.00001,go=(dLat,dLng,n)=>{for(let i=0;i<n;i++){const l=P.at(-1);P.push({lat:l.lat+dLat*step,lng:l.lng+dLng*step});}};
  P.push({lat:32.7,lng:-117.2});go(0,4,100);go(4,0,40);go(0,4,40);go(-4,0,40);go(0,-4,140);
  const runs=laneRuns(P),shared=runs.filter(r=>r[2]);
  assert.ok(shared.length>=2,'both passes of the shared street are lanes');
  assert.ok(runs.some(r=>!r[2]),'the detour is not');
  assert.equal(runs[0][0],0);assert.equal(runs.at(-1)[1],P.length-1);
  for(let i=1;i<runs.length;i++)assert.equal(runs[i][0],runs[i-1][1],'runs join end to end');
});
test('lanes: a route that never doubles back has none', ()=>{const P=[];for(let i=0;i<300;i++)P.push({lat:32.7+i*0.00003,lng:-117.2+Math.sin(i/20)*0.0005});assert.deepEqual(laneRuns(P).map(r=>r[2]),[false]);});

test('lanes: closing a triangle does not turn its distant sides into shared ground',()=>{
  const a={lat:37,lng:-119},b={lat:37.001,lng:-119},c={lat:37,lng:-119.001};
  assert.deepEqual(laneRuns([a,b,c,a]),[[0,3,false]]);
  // Visit both ends of the first edge again, but take a long detour between them.
  const d={lat:37.005,lng:-119.005};
  assert.equal(laneRuns([a,b,c,b,d,a])[0][2],false);
});

test('lanes: 100,000 stationary fixes keep their original indices',()=>{
  const points=Array.from({length:100},(_,i)=>({lat:37,lng:-119+i/100000}));
  const path=[...points,...points.slice(0,-1).reverse()],copies=100000,at=30;
  const repeated=[...path.slice(0,at),...Array(copies).fill(path[at]),...path.slice(at+1)];
  const index=i=>i>at?i+copies-1:i;
  const runs=laneRuns(path);assert.ok(runs.some(r=>r[2]));
  const start=performance.now();
  assert.deepEqual(laneRuns(repeated),runs.map(([a,b,on])=>[index(a),index(b),on]));
  assert.deepEqual(laneRuns(Array(copies).fill(path[0])),[[0,copies-1,false]]);
  assert.ok(performance.now()-start<4000,'stationary fixes should be processed in one pass');
});

import {hikeGroups} from '../public/geo.js';
test('hike history: repeats of one walk group together, newest first; different walks stay apart', ()=>{
  const walk=(id,day,lat0=32.72,len=1)=>({id,startedAt:`2026-11-${String(day).padStart(2,'0')}T10:00:00Z`,distance:1000*len,points:[{lat:lat0,lng:-117.23},{lat:lat0+.009*len,lng:-117.23}]});
  const g=hikeGroups([walk('a',1),walk('b',5),walk('c',3),walk('far',2,32.80),walk('long',4,32.72,2),{id:'r1',routeId:'R',startedAt:'2026-11-01T00:00:00Z',points:[{lat:1,lng:1},{lat:2,lng:2}]},{id:'r2',routeId:'R',startedAt:'2026-11-09T00:00:00Z',points:[{lat:5,lng:5},{lat:6,lng:6}]}]);
  const ids=g.map(x=>x.map(h=>h.id).join(','));
  assert.ok(ids.includes('b,c,a'),'same start, finish and length: one trail, newest first');
  assert.ok(ids.includes('r2,r1'),'same planned route groups even if the tracks differ');
  assert.ok(ids.includes('far')&&ids.includes('long'),'a different place or length is a different trail');
});
