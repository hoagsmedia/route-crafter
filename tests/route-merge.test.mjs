import {test} from 'node:test';
import assert from 'node:assert/strict';
import {diff,mergeRouting,mergeRoute,joinLine,MERGED,
  proposalSections,sectionStatus,applySection,waypointSuggestions,waypointStatus,applyWaypoint} from '../public/route-merge.js';
import {flatten,calculate} from '../public/route-edit.js';

// A route whose legs are "snapped": several points each, tagged by who made them, so we can see which leg survived.
const P=i=>({lat:37+i/100,lng:-119-i/100});
// Each author's leg takes its own line (the midpoint differs), as two different snaps would.
const leg=(a,b,tag)=>({mode:'snap',points:[a,{lat:(a.lat+b.lat)/2+1e-4,lng:(a.lng+b.lng)/2+({base:0,mine:1,theirs:2,x:3}[tag]??4)*1e-5,tag},b]});
const route=(anchors,tag='base')=>({anchors,legs:anchors.slice(1).map((b,i)=>leg(anchors[i],b,tag))});
const valid=r=>{assert.equal(r.legs.length,Math.max(0,r.anchors.length-1));r.legs.forEach((l,i)=>{assert.deepEqual(l.points[0],r.anchors[i]);assert.deepEqual(l.points.at(-1),r.anchors[i+1]);});};
const tags=r=>r.legs.map(l=>l.points[1]?.tag??'new');

test('diff finds inserted, moved and deleted points',()=>{
  const a=[P(0),P(1),P(2),P(3)];
  assert.deepEqual(diff(a,[P(0),P(1),P(9),P(2),P(3)]).hunks,[{s:2,bs:2,e:2,be:3}]);
  assert.deepEqual(diff(a,[P(0),P(8),P(2),P(3)]).hunks,[{s:1,bs:1,e:2,be:2}]);
  assert.deepEqual(diff(a,[P(0),P(2),P(3)]).hunks,[{s:1,bs:1,e:2,be:1}]);
});

test('edits to different parts of the route both survive, with their own snapped legs',()=>{
  const base=route([P(0),P(1),P(2),P(3),P(4),P(5)]);
  // I move point 1; they extend the far end.
  const mine=structuredClone(base);mine.anchors[1]=P(11);mine.legs[0]=leg(P(0),P(11),'mine');mine.legs[1]=leg(P(11),P(2),'mine');
  const theirs=structuredClone(base);theirs.anchors.push(P(6));theirs.legs.push(leg(P(5),P(6),'theirs'));
  const r=mergeRouting(base,mine,theirs);valid(r.routing);
  assert.deepEqual(r.routing.anchors,[P(0),P(11),P(2),P(3),P(4),P(5),P(6)]);
  assert.deepEqual(tags(r.routing),['mine','mine','base','base','base','theirs']);
  assert.deepEqual(r.resnap,[]);assert.equal(r.overlaps,0);
});

test('neighbouring edits keep both points and calculate only the leg between them',()=>{
  const base=route([P(0),P(1),P(2),P(3)]);
  const mine=structuredClone(base);mine.anchors[1]=P(11);mine.legs[0]=leg(P(0),P(11),'mine');mine.legs[1]=leg(P(11),P(2),'mine');
  const theirs=structuredClone(base);theirs.anchors[2]=P(12);theirs.legs[1]=leg(P(1),P(12),'theirs');theirs.legs[2]=leg(P(12),P(3),'theirs');
  const r=mergeRouting(base,mine,theirs);valid(r.routing);
  assert.deepEqual(r.routing.anchors,[P(0),P(11),P(12),P(3)]);
  assert.deepEqual(tags(r.routing),['mine','new','theirs']);assert.deepEqual(r.resnap,[1]);assert.equal(r.overlaps,0);
});

test('adjacent deletions and insertions both survive with a recalculated joining leg',()=>{
  const base=route([P(0),P(1),P(2),P(3)]);
  const mine=route([P(0),P(2),P(3)]);mine.legs[1]=base.legs[2];mine.legs[0]=leg(P(0),P(2),'mine');
  const theirs=structuredClone(base);theirs.anchors.splice(3,0,P(7));theirs.legs.splice(2,1,leg(P(2),P(7),'theirs'),leg(P(7),P(3),'theirs'));
  const r=mergeRouting(base,mine,theirs);valid(r.routing);
  assert.deepEqual(r.routing.anchors,[P(0),P(2),P(7),P(3)]);assert.deepEqual(tags(r.routing),['mine','theirs','theirs']);assert.equal(r.overlaps,0);
});

test('the later save wins a point conflict and records the clash',()=>{
  const base=route([P(0),P(1),P(2)]);
  const mine=structuredClone(base);mine.anchors[1]=P(11);mine.legs=[leg(P(0),P(11),'mine'),leg(P(11),P(2),'mine')];
  const theirs=structuredClone(base);theirs.anchors[1]=P(21);theirs.legs=[leg(P(0),P(21),'theirs'),leg(P(21),P(2),'theirs')];
  const r=mergeRouting(base,mine,theirs);valid(r.routing);
  assert.deepEqual(r.routing.anchors,[P(0),P(11),P(2)]);assert.deepEqual(tags(r.routing),['mine','mine']);assert.ok(r.overlaps>=1);
  // Both appended a point at the end: the same place, so mine wins.
  const m2=structuredClone(base);m2.anchors.push(P(3));m2.legs.push(leg(P(2),P(3),'mine'));
  const t2=structuredClone(base);t2.anchors.push(P(4));t2.legs.push(leg(P(2),P(4),'theirs'));
  const r2=mergeRouting(base,m2,t2);valid(r2.routing);assert.deepEqual(r2.routing.anchors,[P(0),P(1),P(2),P(3)]);assert.equal(r2.overlaps,1);
});

test('a rerouted leg survives unless both sides reroute it and the later save wins',()=>{
  const base=route([P(0),P(1),P(2)]);
  const mine=structuredClone(base);mine.legs[0]=leg(P(0),P(1),'mine');
  const theirs=structuredClone(base);theirs.legs[1]=leg(P(1),P(2),'theirs');
  const r=mergeRouting(base,mine,theirs);assert.deepEqual(tags(r.routing),['mine','theirs']);assert.equal(r.overlaps,0);
  theirs.legs[0]=leg(P(0),P(1),'theirs');assert.deepEqual(tags(mergeRouting(base,mine,theirs).routing),['mine','theirs']);
  assert.equal(mergeRouting(base,mine,theirs).overlaps,1);
});

test('loops (start and finish at the same place) and unchanged sides merge cleanly',()=>{
  const base=route([P(0),P(1),P(2),P(0)]);
  const mine=structuredClone(base);
  const theirs=structuredClone(base);theirs.anchors.splice(2,0,P(5));theirs.legs.splice(1,1,leg(P(1),P(5),'theirs'),leg(P(5),P(2),'theirs'));
  const r=mergeRouting(base,mine,theirs);valid(r.routing);assert.deepEqual(r.routing,theirs);
  assert.deepEqual(mergeRouting(base,theirs,base).routing,theirs);
});

test('route fields merge independently and geometry follows the merged legs',()=>{
  const g=route([P(0),P(1),P(2)]);
  const base={name:'Ridge',notes:'',checkpoints:[],routing:g,points:flatten(g)};
  const mine={...structuredClone(base),name:'Ridge loop'};
  const theirs={...structuredClone(base),notes:'Bring water',checkpoints:[{...P(1),name:'Spring'}],updatedAt:'v2'};
  const r=mergeRoute(base,mine,theirs);
  assert.equal(r.doc.name,'Ridge loop');assert.equal(r.doc.notes,'Bring water');assert.equal(r.doc.checkpoints[0].name,'Spring');
  assert.equal(r.doc.updatedAt,'v2');assert.deepEqual(r.doc.points,flatten(r.doc.routing));assert.equal(r.overlaps,0);
});

test('a calculated join must snap to a trail or report failure',async()=>{
  const base=route([P(0),P(1),P(2),P(3)]);
  const mine=structuredClone(base);mine.anchors[1]=P(11);mine.legs[0]=leg(P(0),P(11),'mine');mine.legs[1]=leg(P(11),P(2),'mine');
  const theirs=structuredClone(base);theirs.anchors[2]=P(12);theirs.legs[1]=leg(P(1),P(12),'theirs');theirs.legs[2]=leg(P(12),P(3),'theirs');
  const r=mergeRouting(base,mine,theirs),trail=[P(11),{lat:37.115,lng:-119.12},{lat:37.118,lng:-119.118},P(12)];
  await calculate(r.routing,r.resnap,async()=>({points:trail}));valid(r.routing);
  assert.equal(r.routing.legs[1].points.length,4,'the join follows the trail');
});

test('the same change made by both is not a clash',()=>{
  const base=route([P(0),P(1),P(2),P(3)]),same=structuredClone(base);same.anchors[2]=P(9);same.legs[1]=leg(P(1),P(9),'x');same.legs[2]=leg(P(9),P(3),'x');
  const r=mergeRouting(base,structuredClone(same),structuredClone(same));assert.equal(r.overlaps,0);assert.deepEqual(r.routing,same);
});

test('leg comparisons ignore changes to trail names and off-trail marks',()=>{
  const base=route([P(0),P(1),P(2)]),mine=structuredClone(base);mine.legs[0].trails=[{name:'Ridge',m:120.4}];mine.legs[0].offTrail=[[0,1]];
  const theirs=structuredClone(base);theirs.legs[0]=leg(P(0),P(1),'theirs');
  const r=mergeRouting(base,mine,theirs);assert.deepEqual(tags(r.routing),['theirs','base']);assert.equal(r.overlaps,0);
});

test('a rerouted leg whose end the other person moved is reported, never dropped silently',()=>{
  const base=route([P(0),P(1),P(2)]);
  const mine=structuredClone(base);mine.legs[1]=leg(P(1),P(2),'mine');
  const theirs=structuredClone(base);theirs.anchors[2]=P(12);theirs.legs[1]=leg(P(1),P(12),'theirs');
  const r=mergeRouting(base,mine,theirs);valid(r.routing);assert.deepEqual(tags(r.routing),['base','theirs']);assert.equal(r.lost,1);
  assert.ok(mergeRouting(base,theirs,mine).overlaps>=1,'the other way round, mine replaced theirs');
});

test('concurrent additions preserve both waypoints',()=>{
  const g=route([P(0),P(1)]),w=(i,name)=>({...P(i),name});
  const base={name:'R',checkpoints:[w(0,'Start')],routing:g,points:flatten(g)};
  const mine={...structuredClone(base),checkpoints:[w(0,'Start'),w(1,'Spring')]};
  const theirs={...structuredClone(base),checkpoints:[w(0,'Trailhead'),w(5,'Camp')]};
  const r=mergeRoute(base,mine,theirs);
  assert.deepEqual(r.doc.checkpoints.map(c=>c.name),['Trailhead','Camp','Spring']);assert.equal(r.overlaps,0);
  const removed=mergeRoute(base,{...structuredClone(base),checkpoints:[]},theirs);assert.deepEqual(removed.doc.checkpoints.map(c=>c.name),['Trailhead','Camp']);
});

test('merging by line id preserves independent additions and uncontested removals',()=>{
  const g=route([P(0),P(1)]),mk=(id,anchors,tag)=>({id,routing:route(anchors,tag)});
  const base={name:'R',checkpoints:[],routing:g,points:flatten(g),lines:[mk('a',[P(5),P(6)])]};
  const mine={...structuredClone(base),lines:[mk('a',[P(5),P(6),P(7)],'mine'),mk('m',[P(8),P(9)],'mine')]};
  const theirs={...structuredClone(base),lines:[mk('a',[P(5),P(6)]),mk('t',[P(10),P(11)],'theirs')]};
  const r=mergeRoute(base,mine,theirs);
  assert.deepEqual(r.doc.lines.map(l=>[l.id,l.routing.anchors.length]),[['a',3],['t',2],['m',2]]);assert.equal(r.overlaps,0);
  const gone=mergeRoute(base,{...structuredClone(base),lines:[]},theirs);assert.deepEqual(gone.doc.lines.map(l=>l.id),['t']);
  const kept=mergeRoute(base,{...structuredClone(base),lines:[]},mine);assert.ok(kept.doc.lines.some(l=>l.id==='a'),'removed here but changed there: the change is kept');assert.equal(kept.lost,1);
});

test('a line joins at the nearest ends and queues the gap for snapping',()=>{
  const R=route([P(0),P(1),P(2)],'route');
  // The line starts right where the route ends: one shared point, no gap.
  const on=joinLine(R,route([P(2),P(3),P(4)],'line'));valid(on.routing);
  assert.deepEqual(on.routing.anchors,[P(0),P(1),P(2),P(3),P(4)]);assert.deepEqual(on.resnap,[]);assert.deepEqual(tags(on.routing),['route','route','line','line']);
  // The line runs toward the route's end from beyond: turned round, a gap leg to snap.
  const turned=joinLine(R,route([P(9),P(8),P(4)],'line'));valid(turned.routing);
  assert.deepEqual(turned.routing.anchors,[P(0),P(1),P(2),P(4),P(8),P(9)]);assert.deepEqual(turned.resnap,[2]);assert.equal(turned.routing.legs[2].mode,'snap');
  assert.deepEqual(turned.routing.legs[3].points.at(0),P(4),'reversed legs run the new way');
  // Nearer the route's start: the line comes first.
  const before=joinLine(R,route([P(-3),P(-2),P(-1)],'line'));valid(before.routing);assert.deepEqual(before.routing.anchors.slice(0,3),[P(-3),P(-2),P(-1)]);assert.equal(before.at,'start');
  // Meeting the route's start exactly: the line bends to it, the route's own legs are untouched.
  const meets=joinLine(R,route([P(-2),P(-1),{lat:P(0).lat+1e-6,lng:P(0).lng}],'line'));valid(meets.routing);
  assert.deepEqual(meets.routing.legs.slice(-2),R.legs);assert.equal(meets.resnap.length,0);
  // An empty route: the line becomes the route.
  assert.deepEqual(joinLine({anchors:[],legs:[]},route([P(3),P(4)])).routing,route([P(3),P(4)]));
});

// ---- Review fixes (Fable 5.2 / Astra 6.2, 2026-11-20) ----
const Q=(a,b)=>({lat:a,lng:b});

test('moving opposite ends of a traced leg keeps its bends (never a straight line)',()=>{
  const A=Q(37,-119),M=Q(37.001,-119.002),B=Q(37.002,-119),A2=Q(36.999,-119),B2=Q(37.003,-119);
  const base={anchors:[A,B],legs:[{mode:'point',points:[A,M,B]}]};
  const mine={anchors:[A2,B],legs:[{mode:'point',points:[A2,M,B]}]},theirs={anchors:[A,B2],legs:[{mode:'point',points:[A,M,B2]}]};
  const r=mergeRouting(base,mine,theirs);
  assert.deepEqual(r.routing.anchors,[A2,B2]);
  assert.deepEqual(r.routing.legs[0].points,[A2,M,B2],'the traced bend survives; only the ends follow the moved points');
});

test('both moving a point to the same spot by different paths is a clash, not a silent pick',()=>{
  const A=Q(37,-119),B=Q(37.002,-119),C=Q(37.004,-119);
  const base={anchors:[A,B],legs:[{mode:'snap',points:[A,B]}]};
  const mine={anchors:[A,C],legs:[{mode:'snap',points:[A,Q(37.002,-119.001),C]}]},theirs={anchors:[A,C],legs:[{mode:'snap',points:[A,Q(37.002,-118.999),C]}]};
  const r=mergeRouting(base,mine,theirs);
  assert.equal(r.overlaps,1);assert.deepEqual(r.routing.legs[0].points,mine.legs[0].points,'the later save wins, and both are told');
  // The same path both ways is no clash.
  assert.equal(mergeRouting(base,mine,structuredClone(mine)).overlaps,0);
});

const oab=o=>({name:'x',points:[Q(37,-119),Q(37.001,-119),Q(37.002,-119),Q(37.001,-119),Q(37,-119)],outAndBack:true,checkpoints:[],
  routing:{anchors:[Q(37,-119),Q(37.001,-119),Q(37.002,-119)],legs:[{mode:'snap',points:[Q(37,-119),Q(37.001,-119)]},{mode:'snap',points:[Q(37.001,-119),Q(37.002,-119)]}]},...o});
test('a merged out & back keeps the way back',()=>{
  const r=mergeRoute(oab(),oab({name:'y'}),oab({notes:'n'}));
  assert.equal(r.doc.outAndBack,true);assert.deepEqual(r.doc.points,oab().points);
});

test('two people renaming the same waypoint leave one waypoint, and the clash is counted',()=>{
  const w=(name,lat=37,id='w1')=>({id,lat,lng:-119,name});
  let r=mergeRoute(oab({checkpoints:[w('Camp')]}),oab({checkpoints:[w('A')]}),oab({checkpoints:[w('B')]}));
  assert.deepEqual(r.doc.checkpoints.map(c=>c.name),['A']);assert.equal(r.overlaps,1);
  // One renames it, the other moves it (same name): one waypoint, the later save's, counted.
  r=mergeRoute(oab({checkpoints:[w('Camp')]}),oab({checkpoints:[w('Lake camp')]}),oab({checkpoints:[w('Camp',37.0005)]}));
  assert.deepEqual(r.doc.checkpoints.map(c=>c.name),['Lake camp']);assert.equal(r.overlaps,1);
  // A rename on one side and a new waypoint on the other: both kept, no clash.
  r=mergeRoute(oab({checkpoints:[w('Camp')]}),oab({checkpoints:[w('Lake camp')]}),oab({checkpoints:[w('Camp'),w('Water',37.001,'w2')]}));
  assert.deepEqual(r.doc.checkpoints.map(c=>c.name),['Lake camp','Water']);assert.equal(r.overlaps,0);
  // Removed by one, renamed by the other: it stays, counted.
  r=mergeRoute(oab({checkpoints:[w('Camp')]}),oab({checkpoints:[]}),oab({checkpoints:[w('Lake camp')]}));
  assert.deepEqual(r.doc.checkpoints.map(c=>c.name),['Lake camp']);assert.equal(r.overlaps,1);
});

test('a folder move made elsewhere is merged and applied, never put back by a later save',()=>{
  assert.ok(MERGED.includes('folder'),'a live pull and a merge both apply the folder');
  // I renamed it here; meanwhile it was moved out of the shared folder on another device.
  const mine=oab({folder:'Shared',name:'renamed'});
  const r=mergeRoute(oab({folder:'Shared'}),mine,oab({folder:'Private'}));
  assert.equal(r.doc.folder,'Private');assert.equal(r.doc.name,'renamed');
  // And a move made here is kept over their unchanged folder.
  const moved=mergeRoute(oab({folder:'Shared'}),oab({folder:'Private'}),oab({folder:'Shared',name:'theirs'}));
  assert.equal(moved.doc.folder,'Private');assert.equal(moved.doc.name,'theirs');assert.equal(moved.overlaps,0);
});

test('keeping a waypoint off the route survives a concurrent rename in either save order',()=>{
  const w={id:'w1',...P(0),name:'Camp'},doc=pin=>oab({checkpoints:[pin]});
  const base=doc(w),detached=doc({...w,guide:false}),renamed=doc({...w,name:'Creek camp'});
  for(const [mine,theirs] of [[detached,renamed],[renamed,detached]]){
    const result=mergeRoute(base,mine,theirs);
    assert.deepEqual(result.doc.checkpoints,[{...w,name:'Creek camp',guide:false}]);assert.equal(result.overlaps,0);
  }
});

test('a waypoint someone else added in the same spot, or with the same name, is never lost',()=>{
  const A={lat:40,lng:-120},B={lat:40.01,lng:-120},A2={lat:40.001,lng:-120.001},d=cp=>oab({checkpoints:cp});
  // Waypoints from before ids: they removed "Waypoint 1" and added "Camp" in its spot; I renamed it "Water".
  let r=mergeRoute(d([{...A,name:'Waypoint 1'}]),d([{...A,name:'Water'}]),d([{...A,name:'Camp'}]));
  assert.deepEqual(r.doc.checkpoints.map(c=>c.name).sort(),['Camp','Water']);
  // They removed "Water" at A and added another "Water" at B; I moved mine to A2.
  r=mergeRoute(d([{...A,name:'Water'}]),d([{...A2,name:'Water'}]),d([{...B,name:'Water'}]));
  assert.deepEqual(r.doc.checkpoints.map(c=>c.lat).sort(),[A2.lat,B.lat]);
  // The same with ids: a new waypoint has its own id, so it is never taken for the old one.
  r=mergeRoute(d([{id:'w1',...A,name:'Waypoint 1'}]),d([{id:'w1',...A,name:'Water'}]),d([{id:'w2',...A,name:'Camp'}]));
  assert.deepEqual(r.doc.checkpoints.map(c=>c.name).sort(),['Camp','Water']);
  r=mergeRoute(d([{id:'w1',...A,name:'Water'}]),d([{id:'w1',...A2,name:'Water'}]),d([{id:'w2',...B,name:'Water'}]));
  assert.deepEqual(r.doc.checkpoints.map(c=>c.id).sort(),['w1','w2']);
  // Without ids, two renames of one waypoint keep both names (nothing is guessed, nothing lost).
  r=mergeRoute(d([{...A,name:'Camp'}]),d([{...A,name:'A'}]),d([{...A,name:'B'}]));
  assert.deepEqual(r.doc.checkpoints.map(c=>c.name).sort(),['A','B']);
});

test('a waypoint I added, saved (reply lost) and then changed keeps my change',()=>{
  const A={lat:40,lng:-120},A2={lat:40.001,lng:-120.001},d=cp=>oab({checkpoints:cp});
  // My base is older than my own save: the server has Y as I first saved it; I have since renamed and moved it.
  let r=mergeRoute(d([]),d([{id:'wY',...A2,name:'Camp'}]),d([{id:'wY',...A,name:'Waypoint 1'}]));
  assert.deepEqual(r.doc.checkpoints,[{id:'wY',...A2,name:'Camp'}]);assert.equal(r.overlaps,1);
  // Unchanged since that save: one waypoint, no clash.
  r=mergeRoute(d([]),d([{id:'wY',...A,name:'Waypoint 1'}]),d([{id:'wY',...A,name:'Waypoint 1'}]));
  assert.equal(r.doc.checkpoints.length,1);assert.equal(r.overlaps,0);
});

test('two waypoints that share an id (an older combined route) are both kept',()=>{
  const d=cp=>oab({checkpoints:cp}),s={id:'wS',lat:40,lng:-120,name:'Spring'},copy={id:'wS',lat:41,lng:-120,name:'Spring (copy)'};
  const r=mergeRoute(d([]),d([s,copy]),d([]));
  assert.deepEqual(r.doc.checkpoints.map(c=>c.name),['Spring','Spring (copy)']);
});

test('a merged out & back too long to double becomes one way, and says so',()=>{
  const n=50001,far=Array.from({length:n},(_,i)=>Q(37.002+i*1e-6,-119));
  const mine=oab();mine.routing.anchors.push(far.at(-1));mine.routing.legs.push({mode:'point',points:[Q(37.002,-119),...far.slice(1)]});
  const r=mergeRoute(oab(),mine,oab({notes:'n'}));
  assert.equal(r.oneWay,true);assert.equal(r.doc.outAndBack,undefined);assert.equal(r.doc.points.length,n+2,'the way out only, never over the limit');
  assert.equal(mergeRoute(oab(),oab({name:'y'}),oab()).oneWay,false);
});

// Suggested changes: what someone who may only suggest changed, section by section, and accepting one at a time.
const proposalPoint=i=>({lat:37+i/100,lng:-119});
// Each leg carries a tag in its middle point, so we can see whose leg is where.
const proposalLeg=(a,b,tag)=>({mode:'snap',points:[a,{lat:(a.lat+b.lat)/2,lng:a.lng+({base:0,prop:1,owner:2}[tag]??3)*1e-4},b]});
const proposalRoute=(ids,tag='base')=>({anchors:ids.map(proposalPoint),legs:ids.slice(1).map((b,i)=>proposalLeg(proposalPoint(ids[i]),proposalPoint(b),tag))});
const tagOf=l=>Math.round((l.points[1].lng+119)*1e4);

test('suggestions split at shared points and accepting one section preserves every other leg',()=>{
  const base=proposalRoute([0,1,2,3,4,5]);
  // Suggested: a new point between 1 and 2, and a rerouted leg 4→5 (points unchanged).
  const prop=structuredClone(base);prop.anchors.splice(2,0,proposalPoint(1.5));prop.legs.splice(1,1,proposalLeg(proposalPoint(1),proposalPoint(1.5),'prop'),proposalLeg(proposalPoint(1.5),proposalPoint(2),'prop'));prop.legs[5]=proposalLeg(proposalPoint(4),proposalPoint(5),'prop');
  const secs=proposalSections(base,prop);
  assert.deepEqual(secs.map(s=>[s.base,s.prop]),[[[1,2],[1,3]],[[4,5],[5,6]]]);
  assert.notEqual(secs[0].key,secs[1].key);
  // Nothing changed: no sections.
  assert.deepEqual(proposalSections(base,structuredClone(base)),[]);
  const [first,second]=secs;
  let cur=base;const s=sectionStatus(base,cur,prop,first);assert.equal(s.status,'pending');
  cur=applySection(cur,prop,first,s.at);valid(cur);
  assert.deepEqual(cur.anchors,[proposalPoint(0),proposalPoint(1),proposalPoint(1.5),proposalPoint(2),proposalPoint(3),proposalPoint(4),proposalPoint(5)]);assert.deepEqual(cur.legs.map(tagOf),[0,1,1,0,0,0]);
  // That one now reads as accepted; the other is still pending, at its new place.
  assert.equal(sectionStatus(base,cur,prop,first).status,'accepted');
  const s2=sectionStatus(base,cur,prop,second);assert.equal(s2.status,'pending');assert.deepEqual(s2.at,[5,6]);
  cur=applySection(cur,prop,second,s2.at);valid(cur);assert.deepEqual(cur,prop,'all accepted: the suggestion itself');
});

test('a suggestion at either end, or a whole new route, applies too',()=>{
  const base=proposalRoute([0,1,2]);
  const longer=structuredClone(base);longer.anchors.push(proposalPoint(3));longer.legs.push(proposalLeg(proposalPoint(2),proposalPoint(3),'prop'));
  const [end]=proposalSections(base,longer);assert.deepEqual(end.base,[2,3]);
  let cur=applySection(base,longer,end,sectionStatus(base,base,longer,end).at);valid(cur);assert.deepEqual(cur,longer);
  const start=structuredClone(base);start.anchors[0]=proposalPoint(-1);start.legs[0]=proposalLeg(proposalPoint(-1),proposalPoint(1),'prop');
  const [s]=proposalSections(base,start);assert.deepEqual(s.base,[-1,1]);
  cur=applySection(base,start,s,sectionStatus(base,base,start,s).at);valid(cur);assert.deepEqual(cur,start);
  const other=proposalRoute([7,8,9],'prop'),[all]=proposalSections(base,other);
  cur=applySection(base,other,all,sectionStatus(base,base,other,all).at);valid(cur);assert.deepEqual(cur,other);
});

test('owner edits block stale suggestions only on the affected stretch',()=>{
  const base=proposalRoute([0,1,2,3,4]),prop=structuredClone(base);
  prop.legs[0]=proposalLeg(proposalPoint(0),proposalPoint(1),'prop');prop.legs[3]=proposalLeg(proposalPoint(3),proposalPoint(4),'prop');
  const [a,b]=proposalSections(base,prop);
  // The owner rerouted 0→1 and added a point at the start meanwhile.
  const cur=structuredClone(base);cur.legs[0]=proposalLeg(proposalPoint(0),proposalPoint(1),'owner');cur.anchors.unshift(proposalPoint(-1));cur.legs.unshift(proposalLeg(proposalPoint(-1),proposalPoint(0),'owner'));
  assert.equal(sectionStatus(base,cur,prop,a).status,'stale');
  const sb=sectionStatus(base,cur,prop,b);assert.equal(sb.status,'pending');assert.deepEqual(sb.at,[4,5]);
  const out=applySection(cur,prop,b,sb.at);valid(out);assert.deepEqual(out.legs.map(tagOf),[2,2,0,0,1]);
});

test('owners can accept waypoint additions, edits and removals separately',()=>{
  const camp={id:'w1',lat:37,lng:-119,name:'Camp'},water={id:'w2',lat:37.1,lng:-119,name:'Water'},old={lat:37.2,lng:-119,name:'Old'};
  const base=[camp,old],prop=[{...camp,name:'Lake camp'},water];
  const s=waypointSuggestions(base,prop);
  assert.deepEqual(s.map(x=>x.kind).sort(),['add','change','remove']);
  let cur=structuredClone(base);for(const x of s){assert.equal(waypointStatus(cur,x),'pending');cur=applyWaypoint(cur,x);assert.equal(waypointStatus(cur,x),'accepted');}
  assert.deepEqual(cur.map(w=>w.name).sort(),['Lake camp','Water']);
  // The owner renamed it meanwhile: the suggested rename is stale.
  const change=s.find(x=>x.kind==='change');assert.equal(waypointStatus([{...camp,name:'High camp'}],change),'stale');
});

test('two identical proposed waypoints without ids can be accepted separately',()=>{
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

test('section comparisons reuse results until the route changes',()=>{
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
