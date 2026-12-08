import {test} from 'node:test';
import assert from 'node:assert/strict';
import {routeIndex,sameRoute,matchRoute,geometryKey,returnLegIndex} from '../public/nav.js';
import {distance,decimate} from '../public/geo.js';
// Walk a sequence of fixes the way shell.js does: each match is constrained by the previous {along, fix}.
function walk(points,fixes,accuracy=10){const index=routeIndex(points);let last=null;return fixes.map(f=>{const m=matchRoute(index,f,last,accuracy);if(m.offRoute<=1000)last={along:m.along,fix:f};return m;});}
const lerp=(a,b,t)=>({lat:a.lat+(b.lat-a.lat)*t,lng:a.lng+(b.lng-a.lng)*t});
const A={lat:37.74,lng:-119.6},B={lat:37.74,lng:-119.55};// ~4.4 km due east
const L=distance([A,B]);
test('a long Point-draw leg is on-route in the middle, with projected remaining distance',()=>{
  const mid={lat:A.lat+10/111195,lng:(A.lng+B.lng)/2};// 10 m north of the leg's midpoint
  const [m]=walk([A,B],[mid]);
  assert.ok(Math.abs(m.offRoute-10)<1,`off ${m.offRoute}`);
  assert.ok(Math.abs(m.remaining-L/2)<5,`remaining ${m.remaining}`);
});
test('a two-point out-and-back return leg counts down instead of showing the outbound remaining',()=>{
  const route=[A,B,A],fixes=[...[0,.25,.5,.75,.9,.99,1].map(t=>lerp(A,B,t)),...[.9,.75,.5,.25,.1].map(t=>lerp(A,B,t))];
  const seen=walk(route,fixes),truth=[...[0,.25,.5,.75,.9,.99,1].map(t=>2*L-t*L),...[.9,.75,.5,.25,.1].map(t=>t*L)];
  seen.forEach((m,i)=>assert.ok(Math.abs(m.remaining-truth[i])<60,`fix ${i}: remaining ${m.remaining.toFixed(0)}, expected ${truth[i].toFixed(0)}`));
});
test('a densely sampled out-and-back prefers the forward match on both legs',()=>{
  const out=Array.from({length:101},(_,i)=>lerp(A,B,i/100)),route=[...out,...out.slice(0,-1).reverse()],total=2*L;
  const ts=[.1,.3,.6,.95,1,.95,.7,.4,.05];
  const seen=walk(route,ts.map(t=>({...lerp(A,B,t),lat:A.lat+3/111195})));// 3 m GPS offset
  let returning=false;
  seen.forEach((m,i)=>{if(ts[i]===1)returning=true;const truth=returning&&ts[i]<1?ts[i]*L:total-ts[i]*L;assert.ok(Math.abs(m.remaining-truth)<(ts[i]>.9?60:15),`fix ${i}: remaining ${m.remaining.toFixed(0)}, expected ${truth.toFixed(0)}`);assert.ok(m.offRoute<5);});
});
test('a loop start/finish matches the start, and far fixes report the true distance',()=>{
  const C={lat:37.76,lng:-119.575},loop=[A,B,C,A];
  const [start]=walk(loop,[A]);assert.equal(start.segment,0);assert.ok(Math.abs(start.remaining-routeIndex(loop).total)<1);
  const far={lat:37.9,lng:-119.6},[m]=walk(loop,[far]);assert.ok(m.offRoute>1000);
});
test('route identity check catches in-place reverse and pop',()=>{
  const pts=[A,B,{lat:37.75,lng:-119.5}],index=routeIndex(pts);assert.ok(sameRoute(index,pts));
  pts.reverse();assert.ok(!sameRoute(index,pts));const again=routeIndex(pts);pts.pop();assert.ok(!sameRoute(again,pts));assert.ok(!sameRoute(null,pts));
});
test('decimate keeps first and last, coordinates only, within the limit',()=>{
  const pts=Array.from({length:12345},(_,i)=>({lat:i/1000,lng:-i/1000,time:'t',altitude:i}));
  const out=decimate(pts);assert.ok(out.length<=5000&&out.length>4000);assert.deepEqual(out[0],{lat:0,lng:-0});assert.deepEqual(out.at(-1),{lat:12.344,lng:-12.344});
  assert.equal(decimate(pts.slice(0,10)).length,10);
});
test('a short backtrack on the outbound leg stays outbound and does not poison later fixes',()=>{
  const out=Array.from({length:51},(_,i)=>lerp(A,B,i/50)),route=[...out,...out.slice(0,-1).reverse()],total=2*L;
  const at=m=>lerp(A,B,m/L);// a position m metres out from A
  const metres=[0,200,400,600,800,1000,970,940,1000,1200,1500];
  const seen=walk(route,metres.map(at));
  seen.forEach((m,i)=>assert.ok(Math.abs(m.remaining-(total-metres[i]))<15,`fix ${i}: remaining ${m.remaining.toFixed(0)}, expected ${(total-metres[i]).toFixed(0)}`));
  // Same walk on a two-point Point-draw out-and-back.
  walk([A,B,A],metres.map(at)).forEach((m,i)=>assert.ok(Math.abs(m.remaining-(total-metres[i]))<15,`2-point fix ${i}: ${m.remaining.toFixed(0)}`));
});
test('a lollipop stem is matched outbound at the start and inbound at the end',()=>{
  const T=A,J={lat:37.74,lng:-119.59},P={lat:37.75,lng:-119.58},Q={lat:37.75,lng:-119.6};
  const stem=Array.from({length:11},(_,i)=>lerp(T,J,i/10)),loop=[J,P,Q,J],route=[...stem,...loop.slice(1),...stem.slice(0,-1).reverse()];
  const index=routeIndex(route),total=index.total,s=distance([T,J]);
  const path=[...stem.slice(0,-1),...[0,.25,.5,.75].flatMap(t=>[lerp(J,P,t)]),...[0,.25,.5,.75].map(t=>lerp(P,Q,t)),...[0,.25,.5,.75].map(t=>lerp(Q,J,t)),...stem.slice().reverse()];
  const seen=walk(route,path),end=seen.at(-1),mid=seen[5];
  assert.ok(Math.abs(mid.remaining-(total-s/2))<15,`stem out ${mid.remaining}`);
  assert.ok(end.remaining<15,`finish ${end.remaining}`);
  assert.ok(Math.abs(seen.at(-6).remaining-s/2)<15,`stem back ${seen.at(-6).remaining}`);
});
test('projection works across the antimeridian',()=>{
  const W={lat:0,lng:179.99},E={lat:0,lng:-179.99},[m]=walk([W,E],[{lat:10/111195,lng:180}]);
  assert.ok(Math.abs(m.offRoute-10)<1,`off ${m.offRoute}`);assert.ok(Math.abs(m.remaining-distance([W,E])/2)<2,`remaining ${m.remaining}`);
  const [n]=walk([W,E],[{lat:0,lng:-179.995}]);assert.ok(n.offRoute<1,`off ${n.offRoute}`);
});
test('the geometry key survives a same-geometry copy and changes on edits',()=>{
  const pts=[A,{lat:37.745,lng:-119.57},B];
  assert.equal(geometryKey(structuredClone(pts)),geometryKey(pts));
  assert.notEqual(geometryKey([...pts].reverse()),geometryKey(pts));
  assert.notEqual(geometryKey([pts[0],{lat:37.7451,lng:-119.57},pts[2]]),geometryKey(pts));
  assert.notEqual(geometryKey(pts.slice(0,2)),geometryKey(pts));
});

test('an early turnaround counts the walked prefix back to zero, including after a reload',()=>{
  const tip=lerp(A,B,.6);
  for(const points of [[A,B],[A,B,A]]){
    const index=routeIndex(points),home=returnLegIndex(index,{...tip,lat:tip.lat+4/111195});
    let prev=null;
    for(const t of [.6,.5,.25,0]){
      const fix=lerp(A,B,t),m=matchRoute(home,fix,prev);
      assert.ok(Math.abs(m.remaining-L*t)<2);
      assert.ok(Math.abs(matchRoute(home,fix).remaining-L*t)<2);
      prev={along:m.along,fix};
    }
    assert.ok(matchRoute(home,B).offRoute>L*.39);
    assert.equal(matchRoute(index,A).remaining,index.total);
  }
});

test('an early turn on the second pass keeps the full walked prefix on reload',()=>{
  const index=routeIndex([A,B,A]),tip=lerp(A,B,.4),along=1.6*L;
  const previous={along:along-30,fix:lerp(A,B,.4+30/L)};
  const live=returnLegIndex(index,tip,previous);
  const restored=returnLegIndex(index,{...tip,fraction:along/index.total});
  for(const home of [live,restored]){
    assert.ok(Math.abs(home.total-along)<1);
    assert.deepEqual(home.points.slice(1),[B,A]);
  }
});
