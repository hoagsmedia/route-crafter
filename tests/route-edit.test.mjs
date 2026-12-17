import {test} from 'node:test';
import assert from 'node:assert/strict';
import {plannerSaveState,routingOf,flatten,calculate,splitLeg,insertRoutePoint,removeAnchor,suggestName,composeName,hasAutomaticName,metres,editableState,hasUnsavedChanges} from '../public/route-edit.js';

const line=(n,lat=37.7,lng=-119.6)=>Array.from({length:n},(_,i)=>({lat:lat+i*0.0001,lng:lng+Math.sin(i/7)*0.001}));
const noSnap=()=>{throw Error('snap must not be called for hand-drawn legs');};

test('inserting a route point keeps a traced bend and chooses the nearest segment across legs',async()=>{
  const a={lat:1,lng:1},bend={lat:1,lng:1.02},b={lat:1.01,lng:1.02},c={lat:1.001,lng:1.01};
  const p={lat:1.0001,lng:1.01},r={anchors:[a,b,c],legs:[{mode:'point',points:[a,bend,b]},{mode:'point',points:[b,c]}]};
  assert.equal(insertRoutePoint(r,p),0);await calculate(r,[0,1],noSnap);
  assert.deepEqual(r.anchors,[a,p,b,c]);assert.deepEqual(flatten(r),[a,p,bend,b,c]);
});

test('inserting a route point in a GPX without routing preserves track order',async()=>{
  for(const n of [4,501]){
    const points=line(n),r=routingOf({points}),p={lat:(points[1].lat+points[2].lat)/2,lng:(points[1].lng+points[2].lng)/2};
    const i=insertRoutePoint(r,p);assert.equal(i,n>500?0:1);await calculate(r,[i,i+1],noSnap);
    assert.deepEqual(flatten(r),[...points.slice(0,2),p,...points.slice(2)]);
  }
});

test('dragging the end of a large imported track keeps every recorded point',async()=>{
  const track=line(1200),doc={points:track,checkpoints:[]};
  const r=routingOf(doc);
  assert.equal(r.anchors.length,2);assert.equal(r.legs[0].points.length,1200);
  r.anchors[1]={lat:37.9,lng:-119.4};
  await calculate(r,[0],noSnap);
  const points=flatten(r);
  assert.equal(points.length,1200,'interior points must survive');
  assert.deepEqual(points[600],track[600]);
  assert.deepEqual(points.at(-1),{lat:37.9,lng:-119.4});
  assert.deepEqual(points[0],track[0]);
});

test('moving a shared anchor recalculates only the adjacent snapped and hand-drawn legs',async()=>{
  const a={lat:37.70,lng:-119.60},b={lat:37.71,lng:-119.59},c={lat:37.72,lng:-119.58};
  const routing={anchors:[a,b,c],legs:[{mode:'snap',points:[a,{lat:37.705,lng:-119.601},b]},{mode:'point',points:[b,c]}]};
  const calls=[];
  const snap=async(s,e)=>{calls.push([s,e]);return {points:[{...s},{lat:37.706,lng:-119.596},{...e,lat:e.lat+0.00001}]};};
  const moved={lat:37.712,lng:-119.588};routing.anchors[1]=moved;
  await calculate(routing,[0,1],snap);
  assert.equal(calls.length,1,'only the snapped leg asks the router');
  // The snapped endpoint becomes the anchor, and the hand-drawn leg follows it.
  assert.deepEqual(routing.anchors[1],{lat:moved.lat+0.00001,lng:moved.lng});
  assert.deepEqual(routing.legs[1].points[0],routing.anchors[1]);
  assert.deepEqual(routing.legs[1].points.at(-1),c);
  const points=flatten(routing);
  assert.equal(points.length,4,'shared anchors are not duplicated');
});

test('a routing failure throws so the caller keeps the old route',async()=>{
  const a={lat:1,lng:1},b={lat:1.01,lng:1.01};
  const routing={anchors:[a,b],legs:[{mode:'snap',points:[a,b]}]};
  await assert.rejects(calculate(routing,[0],async()=>{throw Error('No connected trail nearby.');}),/No connected trail/);
});

test('small hand-drawn routes keep each point as an editable anchor',()=>{
  const r=routingOf({points:line(5),checkpoints:[]});
  assert.equal(r.anchors.length,5);assert.equal(r.legs.length,4);assert.ok(r.legs.every(l=>l.mode==='point'&&l.points.length===2));
  assert.deepEqual(flatten(r),line(5));
});

test('undo snapshots are independent of later edits',()=>{
  const doc={points:line(3),checkpoints:[{lat:1,lng:1,name:'Water'}],routing:routingOf({points:line(3)})};
  const snap=editableState(doc);
  doc.points.reverse();doc.checkpoints[0].name='Camp';doc.routing.anchors.pop();
  assert.deepEqual(snap.points,line(3));assert.equal(snap.checkpoints[0].name,'Water');assert.equal(snap.routing.anchors.length,3);
});

test('unsaved-change detection ignores server-only fields and defaults',()=>{
  const saved={id:'r1',name:'Ridge',points:line(3),checkpoints:[],notes:'',folder:'',color:'#274e3c',weight:4,dashed:false,distance:123,updatedAt:'2026-01-01T00:00:00Z'};
  assert.equal(hasUnsavedChanges(structuredClone(saved),saved),false);
  assert.equal(hasUnsavedChanges({id:'r1',name:'Ridge',points:line(3).map(p=>({...p,extra:1})),checkpoints:[]},saved),false,'defaults and extra point fields are not edits');
  assert.equal(hasUnsavedChanges({...structuredClone(saved),name:'Ridge loop'},saved),true);
  assert.equal(hasUnsavedChanges({...structuredClone(saved),checkpoints:[{lat:1,lng:1,name:'Camp'}]},saved),true);
  assert.equal(hasUnsavedChanges({...structuredClone(saved),routing:routingOf(saved)},saved),true);
  assert.equal(hasUnsavedChanges({name:'Untitled adventure',points:[],checkpoints:[]},null),false);
  assert.equal(hasUnsavedChanges({name:'Draft',points:line(2),checkpoints:[]},null),true);
});

// A mapped trail running north along lng -119.6; taps off it are unofficial-trail points.
const trailSnap=async(a,b)=>{const on=p=>({lat:p.lat,lng:-119.6});return {points:[on(a),{lat:(a.lat+b.lat)/2,lng:-119.6},on(b)]};};

test('lenient snapping moves nearby taps onto the trail and marks distant taps as off-trail',async()=>{
  const start={lat:37.70,lng:-119.6},near={lat:37.71,lng:-119.6001},far={lat:37.72,lng:-119.599};
  const events=[];
  const r={anchors:[start,near],legs:[{mode:'snap',points:[start,near]}]};
  await calculate(r,[0],trailSnap,null,{tolerance:20,onOffTrail:e=>events.push(e)});
  assert.equal(r.anchors[1].lng,-119.6,'9 m off: snapped onto the trail');assert.equal(r.legs[0].offTrail,undefined);
  const s={anchors:[start,far],legs:[{mode:'snap',points:[start,far]}]};
  await calculate(s,[0],trailSnap,null,{tolerance:20,onOffTrail:e=>events.push(e)});
  assert.deepEqual(s.anchors[1],far,'88 m off: the point stays where it was tapped');
  assert.deepEqual(s.legs[0].points.at(-1),far);assert.deepEqual(s.legs[0].points.at(-2),{lat:far.lat,lng:-119.6},'follows the trail first');
  assert.deepEqual(s.legs[0].offTrail,[[2,3]]);assert.equal(events.length,1);assert.ok(events[0].meters>80&&events[0].meters<100);
  // Starting on an unofficial trail and rejoining the mapped one marks the lead-in instead.
  const t={anchors:[far,{lat:37.73,lng:-119.6}],legs:[{mode:'snap',points:[]}]};
  await calculate(t,[0],trailSnap,null,{tolerance:20});
  assert.deepEqual(t.anchors[0],far);assert.deepEqual(t.legs[0].offTrail,[[0,1]]);
});

test('only a missing nearby trail permits a marked straight leg in lenient mode',async()=>{
  const a={lat:37.7,lng:-119.6},b={lat:37.71,lng:-119.58},events=[];
  const r={anchors:[a,b],legs:[{mode:'snap',points:[a,b]}]};
  await calculate(r,[0],async()=>{throw Error('No walkable path within 1500 m. Move the point closer to a trail or use Straight line.');},null,{onOffTrail:e=>events.push(e)});
  assert.deepEqual(r.legs[0].points,[a,b]);assert.deepEqual(r.legs[0].offTrail,[[0,1]]);assert.equal(r.legs[0].mode,'snap','later drags still try the trail');assert.equal(events[0].none,true);
  await assert.rejects(calculate({anchors:[a,b],legs:[{mode:'snap',points:[a,b]}]},[0],async()=>{throw Error('These paths are disconnected in the walking graph.');}),/disconnected/);
});

test('dragging a line adds a point there and splits only that leg',()=>{
  const a={lat:37.7,lng:-119.6},b={lat:37.71,lng:-119.6},c={lat:37.72,lng:-119.6},p={lat:37.705,lng:-119.595};
  const r=splitLeg({anchors:[a,b,c],legs:[{mode:'snap',points:[a,{lat:37.703,lng:-119.6},{lat:37.707,lng:-119.6},b]},{mode:'point',points:[b,c]}]},0,p);
  assert.deepEqual(r.anchors,[a,p,b,c]);assert.deepEqual(r.legs.map(l=>l.mode),['snap','snap','point']);
  // A hand-drawn track keeps its recorded points on both sides of the new point.
  const track=Array.from({length:9},(_,i)=>({lat:37.7+i*.001,lng:-119.6+Math.sin(i)*.0005}));
  const t=splitLeg({anchors:[track[0],track[8]],legs:[{mode:'point',points:track}]},0,{lat:37.7041,lng:-119.6});
  assert.equal(t.anchors.length,3);assert.equal(t.legs[0].points.length+t.legs[1].points.length,track.length+1);
  assert.deepEqual(t.legs[0].points.at(-1),t.anchors[1]);assert.deepEqual(t.legs[1].points[0],t.anchors[1]);
  // A plain straight leg becomes two straight legs through the new point.
  const s=splitLeg({anchors:[a,c],legs:[{mode:'point',points:[a,c]}]},0,p);
  assert.deepEqual(s.anchors,[a,p,c]);
});

test('metres is accurate at hiking scale',()=>{assert.ok(Math.abs(metres({lat:37,lng:-119},{lat:37.001,lng:-119})-111.2)<0.5);});

test('taps along an unmapped trail connect directly instead of detouring to the mapped trail',async()=>{
  // Two taps 40 m apart, both ~150 m east of the mapped trail at lng -119.6.
  const a={lat:37.7,lng:-119.5983},b={lat:37.70036,lng:-119.5983},events=[];
  const r={anchors:[a,b],legs:[{mode:'snap',points:[a,b]}]};
  await calculate(r,[0],trailSnap,null,{tolerance:20,onOffTrail:e=>events.push(e)});
  assert.deepEqual(r.legs[0].points,[a,b]);assert.deepEqual(r.legs[0].offTrail,[[0,1]]);assert.equal(events[0].unmapped,true);
  assert.deepEqual(r.anchors,[a,b],'the taps stay where they were placed');
});

test('Snap to trail on a segment follows the mapped trail even when it is the long way round',async()=>{
  // The same two taps off the mapped trail: asked for explicitly, the segment goes out to the trail, along it and back,
  // with only the gaps from the taps to the trail straight (dashed); the taps stay where they were.
  const a={lat:37.7,lng:-119.5983},b={lat:37.70036,lng:-119.5983},events=[];
  const r={anchors:[a,b],legs:[{mode:'snap',points:[a,b]}]};
  await calculate(r,[0],trailSnap,null,{tolerance:20,insist:new Set([0]),onOffTrail:e=>events.push(e)});
  assert.ok(r.legs[0].points.length>2,'it follows the trail');assert.ok(!events.some(e=>e.unmapped),'not reported as an unmapped shortcut');
  assert.deepEqual(r.legs[0].points[0],a);assert.deepEqual(r.legs[0].points.at(-1),b);assert.deepEqual(r.anchors,[a,b]);
});

test('removing an interior point joins its neighbours and removing an endpoint drops its leg',()=>{
  const p=i=>({lat:37.7+i/100,lng:-119.6});
  const route=()=>({anchors:[p(0),p(1),p(2),p(3)],legs:[{mode:'snap',points:[p(0),p(.5),p(1)]},{mode:'point',points:[p(1),p(2)]},{mode:'snap',points:[p(2),p(3)]}]});
  let r=route();assert.deepEqual(removeAnchor(r,1),[0],'the new joining leg is recalculated');
  assert.deepEqual(r.anchors,[p(0),p(2),p(3)]);assert.deepEqual(r.legs[0],{mode:'snap',points:[p(0),p(2)]},'keeps the earlier leg\'s mode');assert.equal(r.legs.length,2);
  r=route();assert.deepEqual(removeAnchor(r,0),[]);assert.deepEqual(r.anchors[0],p(1));assert.equal(r.legs.length,2);assert.deepEqual(flatten(r)[0],p(1));
  r=route();assert.deepEqual(removeAnchor(r,3),[]);assert.deepEqual(r.anchors.at(-1),p(2));assert.equal(r.legs.length,2);
  r={anchors:[p(0)],legs:[]};removeAnchor(r,0);assert.deepEqual(r,{anchors:[],legs:[]});
  r=route();assert.deepEqual(removeAnchor(r,9),[]);assert.equal(r.anchors.length,4,'an unknown index changes nothing');
});

test('new routes are named from their longest trails, with Loop or Out & Back',()=>{
  const at=(lat,lng)=>({lat,lng}),leg=(trails,points=[at(37,-119),at(37.01,-119)])=>({mode:'snap',points,trails});
  const line={points:[at(37,-119),at(37.01,-119),at(37.02,-119)],routing:{legs:[leg([{name:'Mist Trail',m:900},{name:'Spur',m:40}]),leg([{name:'John Muir Trail',m:600}])]}};
  assert.equal(suggestName(line),'Mist Trail & John Muir Trail','short connectors are left out');
  const loop={points:[at(37,-119),at(37.01,-119),at(37.01,-118.99),at(37.0005,-119)],routing:{legs:[leg([{name:'Panorama Trail',m:3000}])]}};
  assert.equal(suggestName(loop),'Panorama Trail Loop');
  assert.equal(suggestName({...line,outAndBack:true}),'Mist Trail & John Muir Trail Out & Back');
  assert.equal(suggestName({points:line.points,routing:{legs:[{mode:'point',points:line.points}]}}),'','no named trail, no suggestion');
});

test('automatic names put the highest summit first and preserve typed names',()=>{
  const trails=[{name:'Mist Trail',m:2000},{name:'John Muir Trail',m:1500}];
  assert.equal(composeName({trails,peaks:[{name:'Half Dome',ele:2694}]}),'Half Dome via Mist Trail');
  assert.equal(composeName({trails,peaks:[{name:'Liberty Cap',ele:2142},{name:'Half Dome',ele:2694}]}),'Half Dome & Liberty Cap via Mist Trail');
  assert.equal(composeName({trails:[],peaks:[{name:'Mount Dana'}]}),'Mount Dana');
  assert.equal(composeName({trails:[{name:'Half Dome Trail',m:300}],peaks:[{name:'Half Dome',ele:2694}]}),'Half Dome');
  assert.equal(composeName({trails,loop:true}),'Mist Trail & John Muir Trail Loop');
  for(const auto of ['Hike Nov 16, 2026 at 11:41','Apple Watch hike · Oct 29, 2025','Health walk · Mar 20, 2022','Recorded hike'])assert.ok(hasAutomaticName(auto),auto);
  for(const typed of ['Half Dome with Maria','Untitled adventure','Hiking club'])assert.equal(hasAutomaticName(typed),false,typed);
});

test('a leg that falls back to a straight line forgets the trail and summit names it had when snapped',async()=>{
  const a={lat:37.7,lng:-119.5},b={lat:37.71,lng:-119.49};
  const r={anchors:[a,b],legs:[{mode:'snap',points:[a,b],trails:[{name:'Mist Trail',m:900}],peaks:[{name:'Half Dome',ele:2694}]}]};
  await calculate(r,[0],async()=>{throw Error('No walkable path within 200 m.');});
  assert.equal(r.legs[0].trails,undefined);assert.equal(r.legs[0].peaks,undefined);
  assert.equal(suggestName({points:flatten(r),routing:r}),'');
});

test('a dragged (pinned) point stays exactly where it was dropped, even right beside a trail',async()=>{
  const a={lat:37.7,lng:-119.5},b={lat:37.71,lng:-119.5},nearTrail={lat:37.71,lng:-119.49995};
  // The snapper puts both ends on a trail a few metres from where they were placed.
  const snap=async(x,y)=>({points:[{lat:x.lat,lng:x.lng+.00004},{lat:(x.lat+y.lat)/2,lng:x.lng+.00004},{lat:y.lat,lng:-119.5}]});
  const tapped={anchors:[a,nearTrail],legs:[{mode:'snap',points:[a,nearTrail]}]};
  await calculate(tapped,[0],snap,null,{tolerance:20});
  assert.notDeepEqual(tapped.anchors[1],nearTrail,'a tap close to the trail moves onto it');
  const dragged={anchors:[a,nearTrail],legs:[{mode:'snap',points:[a,nearTrail]}]};
  await calculate(dragged,[0],snap,null,{tolerance:20,pinned:new Set([1])});
  assert.deepEqual(dragged.anchors[1],nearTrail,'the dragged point stays put');
  assert.deepEqual(dragged.legs[0].points.at(-1),nearTrail,'the route reaches it');
  assert.equal(dragged.legs[0].offTrail,undefined,'a few metres of connector is not reported as off-trail');
});

test('removing an inserted anchor preserves every bend of an imported track',async()=>{
  const points=Array.from({length:600},(_,i)=>({lat:37+i/100000,lng:-119+Math.sin(i)/10000}));
  const r=routingOf({points});splitLeg(r,0,points[300]);
  const legs=removeAnchor(r,1);assert.deepEqual(legs,[]);
  await calculate(r,legs,()=>assert.fail('a traced leg cannot be snapped'));
  assert.deepEqual(flatten(r),points);assert.deepEqual(r.anchors,[points[0],points.at(-1)]);
});

// A copy of your own is a plain route: nothing of the share it came from stays on it (a leftover canSuggest would make
// the copy read-only in the planner).
test('your own copy of a shared route carries none of the share',async()=>{
  const {SHARED_FIELDS,unshare}=await import('../public/route-edit.js');
  const shared={name:'Ridge',points:[],sharedBy:'a@example.com',sharedByName:'A',grantId:'g',canEdit:false,canSuggest:true,proposal:{},kind:'routes',editedBy:'a@example.com',editedByName:'A'};
  assert.deepEqual(unshare(shared),{name:'Ridge',points:[]});
  const {readFileSync}=await import('node:fs'),shell=readFileSync(new URL('../public/shell.js',import.meta.url),'utf8');
  const ownCopy=shell.match(/const ownCopy=.*/)[0];
  assert.match(ownCopy,/unshare\(rest\)/);for(const k of SHARED_FIELDS)assert.ok(!new RegExp(`\\b${k}:_`).test(ownCopy));
});

test('segment selection survives a repaint and expires on reverse, undo or route replacement',async()=>{
  const {adjacentLegs,legSelection}=await import('../public/route-edit.js'),r=routingOf({points:line(4)});
  assert.deepEqual(adjacentLegs(0,3,true),[2,0]);assert.deepEqual(adjacentLegs(0,3,false),[0]);assert.deepEqual(adjacentLegs(3,3,false),[2]);
  const selection=legSelection(r,[1]);assert.ok(selection.current(r));assert.ok(!selection.current(structuredClone(r)));
  r.anchors.reverse();r.legs.reverse();assert.ok(!selection.current(r));
});

test('imported legs can be selected without changing the route; snapping a selection keeps its neighbouring endpoints',async()=>{
  const {displayedRouting,legSelection}=await import('../public/route-edit.js'),doc={points:line(510)};
  const r=displayedRouting(doc),selected=legSelection(r,[0]);assert.equal(r.legs[0].points.length,510);
  assert.ok(selected.current(displayedRouting(doc)));assert.equal(doc.routing,undefined);
  doc.points=doc.points.slice().reverse();assert.ok(!selected.current(displayedRouting(doc)));
  const route=routingOf({points:line(4)}),neighbour=structuredClone(route.legs[2]);route.legs[1].mode='snap';
  await calculate(route,[1],trailSnap,null,{pinned:new Set([1,2]),insist:new Set([1])});
  assert.deepEqual(route.legs[2],neighbour);assert.deepEqual(route.legs[1].points.at(-1),neighbour.points[0]);
});

test('deleting selected segments trims ends and reconnects both boundary anchors of an interior stretch',async()=>{
  const {deleteLegs}=await import('../public/route-edit.js');
  const points=line(6);
  for(const [removed,kept,reconnect] of [
    [[0,1],[2,3,4,5],[]],[[3,4],[0,1,2,3],[]],[[1,2],[0,1,3,4,5],[1]],
    [[0,4],[1,2,3,4],[]],[[0,1,2,3,4],[0],[]]
  ]){
    const r=routingOf({points});
    assert.deepEqual(deleteLegs(r,removed),reconnect);
    assert.deepEqual(r.anchors,kept.map(i=>points[i]));
    assert.deepEqual(flatten(r),r.anchors);
    for(const [i,leg] of r.legs.entries())assert.deepEqual(leg.points,[r.anchors[i],r.anchors[i+1]]);
  }
});

test('an interior deletion leaves the following snapped or traced leg intact',async()=>{
  const {deleteLegs}=await import('../public/route-edit.js');
  for(const [mode,nextMode] of [['point','snap'],['snap','point']]){
    const r=routingOf({points:line(6)}),next=r.legs[3];
    r.legs[1].mode=mode;
    Object.assign(next,{mode:nextMode,rough:[[0,1]],offTrail:[[1,2]]});
    next.points.splice(1,0,{lat:next.points[0].lat+.001,lng:next.points[0].lng});
    next.points[0]={...next.points[0],altitude:100};
    const expected=structuredClone(next),end=r.anchors[3];
    const changed=deleteLegs(r,[1,2]);
    assert.equal(r.anchors[2],end);
    assert.equal(r.legs[2],next);
    assert.equal(r.legs[1].mode,mode);
    await calculate(r,changed,trailSnap,null,{pinned:new Set([1,2])});
    assert.deepEqual(next,expected);
  }
});

test('Delete stays unavailable for a lone interior leg',async()=>{
  const {deleteKeepsShape}=await import('../public/route-edit.js');
  const r={legs:[0,1,2,3].map(()=>({mode:'snap',points:[]}))};
  assert.equal(deleteKeepsShape(r,[1]),true);   // rebuilt between the same two points
  assert.equal(deleteKeepsShape(r,[1,3]),false); // the last leg is trimmed
  assert.equal(deleteKeepsShape(r,[1,2]),false); // a run of two drops the point between
  assert.equal(deleteKeepsShape(r,[0]),false);   // the first leg is trimmed
  assert.equal(deleteKeepsShape({legs:[{}]},[0]),false);
});

test('planner Save labels and availability follow the edit and acknowledgement',()=>{
  const state=changes=>plannerSaveState({points:2,name:'Trail',...changes});
  for(const [changes,label,enabled] of [
    [{},'Saved',false],[{dirty:true},'Save',true],[{draft:true},'Finalize draft',true],
    [{draft:true,dirty:true},'Finalize draft',true],[{saving:true,draft:true},'Saving…',false],
    [{suggest:true,dirty:true},'Send suggestion',true],[{suggest:true,sent:true,dirty:true},'Suggestion sent',false],
  ]){
    const s=state(changes);assert.equal(s.label,label);assert.equal(!s.reason,enabled);
  }
  for(const points of [0,1])assert.match(state({points,draft:true}).reason,/two route points/);
  assert.match(state({dirty:true,routing:true}).reason,/calculation/);
  assert.match(state({dirty:true,removing:true}).reason,/removed/);
  assert.match(state({dirty:true,name:'  '}).reason,/name/);
});

test('editing a proposed waypoint name marks the suggestion as changed',()=>{
  const points=[{lat:1,lng:2},{lat:2,lng:3}],saved={name:'Trail',notes:'',points,checkpoints:[{lat:1,lng:2,name:'Camp'}]};
  const open={...saved,canSuggest:true,notes:'Earlier editor change',checkpoints:[{name:'Camp',lng:2,lat:1}]};
  const fields=['points','checkpoints','routing'];
  assert.equal(hasUnsavedChanges(open,saved,fields),false);
  assert.equal(hasUnsavedChanges({...open,canSuggest:false},saved),true);
  assert.equal(hasUnsavedChanges({...open,checkpoints:[{...open.checkpoints[0],name:'Water'}]},saved,fields),true);
});
