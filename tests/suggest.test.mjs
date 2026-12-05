import {test} from 'node:test';
import assert from 'node:assert/strict';
import {proposalSections,sectionStatus,applySection,waypointSuggestions,waypointStatus,applyWaypoint} from '../public/route-merge.js';

// Suggested changes: what someone who may only suggest changed, section by section, and accepting one at a time.
const P=i=>({lat:37+i/100,lng:-119});
// Each leg carries a tag in its middle point, so we can see whose leg is where.
const leg=(a,b,tag)=>({mode:'snap',points:[a,{lat:(a.lat+b.lat)/2,lng:a.lng+({base:0,prop:1,owner:2}[tag]??3)*1e-4},b]});
const route=(ids,tag='base')=>({anchors:ids.map(P),legs:ids.slice(1).map((b,i)=>leg(P(ids[i]),P(b),tag))});
const valid=r=>{assert.equal(r.legs.length,Math.max(0,r.anchors.length-1));r.legs.forEach((l,i)=>{assert.deepEqual(l.points[0],r.anchors[i]);assert.deepEqual(l.points.at(-1),r.anchors[i+1]);});};
const tagOf=l=>Math.round((l.points[1].lng+119)*1e4);

test('a suggestion splits into sections between points both versions kept',()=>{
  const base=route([0,1,2,3,4,5]);
  // Suggested: a new point between 1 and 2, and a rerouted leg 4→5 (points unchanged).
  const prop=structuredClone(base);prop.anchors.splice(2,0,P(1.5));prop.legs.splice(1,1,leg(P(1),P(1.5),'prop'),leg(P(1.5),P(2),'prop'));prop.legs[5]=leg(P(4),P(5),'prop');
  const secs=proposalSections(base,prop);
  assert.deepEqual(secs.map(s=>[s.base,s.prop]),[[[1,2],[1,3]],[[4,5],[5,6]]]);
  assert.notEqual(secs[0].key,secs[1].key);
  // Nothing changed: no sections.
  assert.deepEqual(proposalSections(base,structuredClone(base)),[]);
});

test('accepting one section puts in exactly its points and legs, and leaves the rest of the route alone',()=>{
  const base=route([0,1,2,3,4,5]),prop=structuredClone(base);
  prop.anchors.splice(2,0,P(1.5));prop.legs.splice(1,1,leg(P(1),P(1.5),'prop'),leg(P(1.5),P(2),'prop'));prop.legs[5]=leg(P(4),P(5),'prop');
  const [first,second]=proposalSections(base,prop);
  let cur=base;const s=sectionStatus(base,cur,prop,first);assert.equal(s.status,'pending');
  cur=applySection(cur,prop,first,s.at);valid(cur);
  assert.deepEqual(cur.anchors,[P(0),P(1),P(1.5),P(2),P(3),P(4),P(5)]);assert.deepEqual(cur.legs.map(tagOf),[0,1,1,0,0,0]);
  // That one now reads as accepted; the other is still pending, at its new place.
  assert.equal(sectionStatus(base,cur,prop,first).status,'accepted');
  const s2=sectionStatus(base,cur,prop,second);assert.equal(s2.status,'pending');assert.deepEqual(s2.at,[5,6]);
  cur=applySection(cur,prop,second,s2.at);valid(cur);assert.deepEqual(cur,prop,'all accepted: the suggestion itself');
});

test('a suggestion at either end, or a whole new route, applies too',()=>{
  const base=route([0,1,2]);
  const longer=structuredClone(base);longer.anchors.push(P(3));longer.legs.push(leg(P(2),P(3),'prop'));
  const [end]=proposalSections(base,longer);assert.deepEqual(end.base,[2,3]);
  let cur=applySection(base,longer,end,sectionStatus(base,base,longer,end).at);valid(cur);assert.deepEqual(cur,longer);
  const start=structuredClone(base);start.anchors[0]=P(-1);start.legs[0]=leg(P(-1),P(1),'prop');
  const [s]=proposalSections(base,start);assert.deepEqual(s.base,[-1,1]);
  cur=applySection(base,start,s,sectionStatus(base,base,start,s).at);valid(cur);assert.deepEqual(cur,start);
  const other=route([7,8,9],'prop'),[all]=proposalSections(base,other);
  cur=applySection(base,other,all,sectionStatus(base,base,other,all).at);valid(cur);assert.deepEqual(cur,other);
});

test('a stretch the owner changed since the suggestion is stale, never overwritten; elsewhere it still applies',()=>{
  const base=route([0,1,2,3,4]),prop=structuredClone(base);
  prop.legs[0]=leg(P(0),P(1),'prop');prop.legs[3]=leg(P(3),P(4),'prop');
  const [a,b]=proposalSections(base,prop);
  // The owner rerouted 0→1 and added a point at the start meanwhile.
  const cur=structuredClone(base);cur.legs[0]=leg(P(0),P(1),'owner');cur.anchors.unshift(P(-1));cur.legs.unshift(leg(P(-1),P(0),'owner'));
  assert.equal(sectionStatus(base,cur,prop,a).status,'stale');
  const sb=sectionStatus(base,cur,prop,b);assert.equal(sb.status,'pending');assert.deepEqual(sb.at,[4,5]);
  const out=applySection(cur,prop,b,sb.at);valid(out);assert.deepEqual(out.legs.map(tagOf),[2,2,0,0,1]);
});

test('waypoints suggested: added, renamed or moved, removed; each accepted on its own',()=>{
  const camp={id:'w1',lat:37,lng:-119,name:'Camp'},water={id:'w2',lat:37.1,lng:-119,name:'Water'},old={lat:37.2,lng:-119,name:'Old'};
  const base=[camp,old],prop=[{...camp,name:'Lake camp'},water];
  const s=waypointSuggestions(base,prop);
  assert.deepEqual(s.map(x=>x.kind).sort(),['add','change','remove']);
  let cur=structuredClone(base);for(const x of s){assert.equal(waypointStatus(cur,x),'pending');cur=applyWaypoint(cur,x);assert.equal(waypointStatus(cur,x),'accepted');}
  assert.deepEqual(cur.map(w=>w.name).sort(),['Lake camp','Water']);
  // The owner renamed it meanwhile: the suggested rename is stale.
  const change=s.find(x=>x.kind==='change');assert.equal(waypointStatus([{...camp,name:'High camp'}],change),'stale');
});

test('two identical waypoints without ids suggested: two suggestions, each accepted on its own',()=>{
  const w={lat:37,lng:-119,name:'Spring'},s=waypointSuggestions([],[w,{...w}]);
  assert.equal(s.length,2);assert.notEqual(s[0].key,s[1].key);
  let cur=applyWaypoint([],s[0]);assert.equal(waypointStatus(cur,s[0]),'accepted');assert.equal(waypointStatus(cur,s[1]),'pending');
  cur=applyWaypoint(cur,s[1]);assert.equal(cur.length,2);assert.equal(waypointStatus(cur,s[1]),'accepted');
});

test('an accepted waypoint suggestion stays accepted when the owner later takes its route point away',()=>{
  const add={lat:37,lng:-119,name:'Spring'},[a]=waypointSuggestions([],[add]);
  const kept=applyWaypoint([],a);kept[0].guide=false;assert.equal(waypointStatus(kept,a),'accepted');
  const base=[{id:'w1',lat:37,lng:-119,name:'Camp'}],[c]=waypointSuggestions(base,[{...base[0],name:'Creek camp'}]);
  const renamed=applyWaypoint(base,c);renamed[0].guide=false;assert.equal(waypointStatus(renamed,c),'accepted');
  // Only whether a waypoint guides the route differs: nothing to suggest.
  assert.deepEqual(waypointSuggestions(base,[{...base[0],guide:false}]),[]);
});

test('a suggestion touching hundreds of stretches is compared with the route once, not once per stretch; a route changed in place is compared again',()=>{
  const n=500,at=(i,o=0)=>({lat:37+i*1e-4+o,lng:-119}),make=o=>{const anchors=Array.from({length:n},(_,i)=>at(i,i%2?o:0));return {anchors,legs:anchors.slice(1).map((b,i)=>({mode:'point',points:[anchors[i],b]}))};};
  const base=make(0),prop=make(1e-5),secs=proposalSections(base,prop);assert.equal(secs.length,250);
  // One comparison of two 500-point versions, timed; every section together must cost nowhere near 250 of them.
  const timed=fn=>{const t=performance.now();fn();return performance.now()-t;};
  const one=Math.min(...Array.from({length:5},(_,k)=>timed(()=>sectionStatus(base,make(k*1e-6+2e-5),prop,secs[0]))));
  const cur=structuredClone(base),all=timed(()=>{for(const s of secs)assert.equal(sectionStatus(base,cur,prop,s).status,'pending');});
  assert.ok(all<40*one+20,`250 sections took ${all.toFixed(0)} ms; one comparison takes ${one.toFixed(1)} ms`);
  // The same objects, changed in place (as Reverse does): never answered from the comparison remembered before.
  const [first]=secs,[cf,ct]=sectionStatus(base,cur,prop,first).at;
  cur.anchors.splice(cf+1,ct-cf-1,...prop.anchors.slice(first.prop[0]+1,first.prop[1]));cur.legs.splice(cf,ct-cf,...prop.legs.slice(first.prop[0],first.prop[1]));
  assert.equal(sectionStatus(base,cur,prop,first).status,'accepted');
});
