import {test} from 'node:test';
import assert from 'node:assert/strict';
import {routeOnGraph,roughness} from '../public/routing.js';
import {calculate,viaWaypoints,removeAnchor} from '../public/route-edit.js';
import {validateDocument} from '../lib/geo.mjs';

// Planning help: unmaintained or rough trail is avoided and marked; waypoints you drop guide where a tap goes.
const node=(id,lat,lon)=>({type:'node',id,lat,lon});
// Two ways from A (1) to B (4): a short faint cross-country route straight across, and a longer maintained trail round.
const graph=(rough={trail_visibility:'bad'})=>({elements:[node(1,37,-119),node(2,37.003,-119),node(3,37.003,-118.996),node(4,37,-118.996),node(5,37,-118.998),
  {type:'way',id:10,nodes:[1,2,3,4],tags:{highway:'path',name:'Maintained Trail',sac_scale:'hiking'}},
  {type:'way',id:11,nodes:[1,5,4],tags:{highway:'path',name:'Basin Route',...rough}}]});
const A={lat:37,lng:-119},B={lat:37,lng:-118.996};

test('which paths count as unmaintained or rough',()=>{
  for(const tags of [{informal:'yes'},{trail_visibility:'bad'},{trail_visibility:'horrible'},{trail_visibility:'no'},{sac_scale:'demanding_mountain_hiking'},{sac_scale:'alpine_hiking'}])assert.ok(roughness({highway:'path',...tags})>1,JSON.stringify(tags));
  for(const tags of [{},{sac_scale:'hiking'},{sac_scale:'mountain_hiking'},{trail_visibility:'intermediate'},{informal:'no'}])assert.equal(roughness({highway:'path',...tags}),1,JSON.stringify(tags));
});

test('a maintained trail wins over a shorter rough route; with only the rough one, it is marked',()=>{
  // The rough route is 356 m, the trail 1 027 m: twice the rough cost still loses to the trail only when it is rougher.
  const scramble=routeOnGraph(graph({sac_scale:'demanding_alpine_hiking'}),A,B);
  assert.ok(scramble.trails.every(t=>t.name==='Maintained Trail'),'a scramble is a last resort');assert.equal(scramble.rough,undefined);
  // The rough route alone: it is used, and the result says where.
  const only={elements:graph().elements.filter(e=>e.id!==10)};const r=routeOnGraph(only,A,B);
  assert.deepEqual(r.rough,[[0,r.points.length-1]]);
});

test('a calculated leg keeps where it is rough, past a straight start to a far tap',async()=>{
  const snap=async()=>({points:[{lat:37.001,lng:-119},{lat:37.002,lng:-119},{lat:37.003,lng:-119}],rough:[[1,2]]});
  const far={lat:37.001,lng:-119.01},r={anchors:[far,{lat:37.003,lng:-119}],legs:[{mode:'snap',points:[]}]};
  await calculate(r,[0],snap,null,{tolerance:20});
  assert.equal(r.legs[0].points.length,4,'a straight start to where you tapped');assert.deepEqual(r.legs[0].rough,[[2,3]]);
  // Kept by the server, malformed ranges dropped (they only change how it is drawn).
  const doc=v=>validateDocument({name:'R',points:r.anchors,routing:{anchors:r.anchors,legs:[{...r.legs[0],rough:v}]}});
  assert.deepEqual(doc([[2,3]]).routing.legs[0].rough,[[2,3]]);
  assert.equal(doc([[3,9]]).routing.legs[0].rough,undefined);assert.equal(doc('x').routing.legs[0].rough,undefined);
});

test('waypoints on the way guide a tap: nearest first, never one already on the route or far out of the way',()=>{
  const route=[{lat:37,lng:-119},{lat:37.01,lng:-119}],from=route.at(-1),to={lat:37.05,lng:-119};
  const w=(name,lat,lng)=>({lat,lng,name});
  const cps=[w('Lake',37.04,-119.005),w('Camp',37.02,-119.004),w('On route',37.005,-119),w('Far away',37.02,-118.9),w('At the tap',37.05,-119)];
  assert.deepEqual(viaWaypoints([route],cps,from,to).map(p=>cps.find(c=>c.lat===p.lat&&c.lng===p.lng).name),['Camp','Lake']);
  // Already passed by the route between two of its points (not only near its vertices): not a stop.
  assert.deepEqual(viaWaypoints([[{lat:37,lng:-119},{lat:37.03,lng:-119}]],[w('Mid',37.02,-119.0001)],{lat:37.03,lng:-119},to),[]);
  assert.deepEqual(viaWaypoints([route],[],from,to),[]);
});

// ---- Opus 5 review of the guidance ----
const east=(m,north=0)=>({lat:37+north/111320,lng:-119+m/(111320*Math.cos(37*Math.PI/180))});
const names=(list,cps)=>list.map(p=>cps.find(c=>Math.abs(c.lat-p.lat)<1e-9&&Math.abs(c.lng-p.lng)<1e-9)?.name);
test('guidance: no zigzag, nothing behind you, nothing far to the side of a short tap',()=>{
  const cps=[{...east(300),name:'300'},{...east(900),name:'900'},{...east(-400),name:'-400'}];
  assert.deepEqual(names(viaWaypoints([],cps,east(0),east(1000)),cps),['300','900'],'in order along the way; the one behind is left');
  assert.deepEqual(viaWaypoints([],[{...east(50,1400),name:'aside'}],east(0),east(100)),[],'a 100 m tap does not reach 1.4 km to the side');
  assert.deepEqual(viaWaypoints([],[{...east(-350),name:'behind'}],east(0),east(2000)),[]);
  // Two at one spot are one stop; a waypoint whose route point was removed on purpose is not a stop again.
  assert.equal(viaWaypoints([],[{...east(500),name:'a'},{...east(500.5),name:'b'}],east(0),east(1000)).length,1);
  assert.deepEqual(viaWaypoints([],[{...east(500),name:'kept',guide:false}],east(0),east(1000)),[]);
  // Someone's own line counts as drawn: a waypoint on it is not pulled into yours.
  assert.deepEqual(viaWaypoints([[east(400,-100),east(400,100)]],[{...east(400),name:'on their line'}],east(0),east(1000)),[]);
});
test('guidance: Cottonwood Lakes to the Whitney summit goes by Crabtree, then Guitar Lake (the trail swings west, past the summit line)',()=>{
  const cps=[{lat:36.573,lng:-118.3194,name:'Guitar Lake'},{lat:36.5586,lng:-118.36,name:'Crabtree Meadow'}];
  assert.deepEqual(names(viaWaypoints([],cps,{lat:36.4876,lng:-118.2065},{lat:36.5785,lng:-118.2923}),cps),['Crabtree Meadow','Guitar Lake']);
});
test('rough on one long segment, and kept when a removed point joins legs',()=>{
  const g={elements:[node(1,37,-119),node(2,37.01,-119),{type:'way',id:9,nodes:[1,2],tags:{highway:'path',informal:'yes'}}]};
  const r=routeOnGraph(g,{lat:37.002,lng:-119},{lat:37.008,lng:-119});assert.deepEqual(r.rough,[[0,r.points.length-1]]);
  const P=i=>({lat:37+i/1000,lng:-119});
  const routing={anchors:[P(0),P(3),P(6)],legs:[{mode:'snap',points:[P(0),P(1),P(2),P(3)],rough:[[1,2]]},{mode:'point',points:[P(3),P(4),P(5),P(6)],offTrail:[[0,1]]}]};
  removeAnchor(routing,1);assert.deepEqual(routing.legs[0].rough,[[1,2]]);assert.deepEqual(routing.legs[0].offTrail,[[3,4]]);
  // The server keeps a waypoint's guide:false.
  assert.equal(validateDocument({name:'R',points:[P(0),P(1)],checkpoints:[{...P(0),name:'W',guide:false}]}).checkpoints[0].guide,false);
});

test('removing a route point persists its waypoint choice in the same edit, including the last point',async()=>{
  const {readFileSync}=await import('node:fs'),{runInNewContext}=await import('node:vm');
  const helpers=await import('../public/route-edit.js'),app=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
  const fn=(start,end)=>app.slice(app.indexOf(start),app.indexOf(end,app.indexOf(start)));
  const edit=fn('async function routeEdit(','// In Snap mode'),remove=fn('async function deleteAnchor(','// While a route point');
  for(const n of [1,2])for(const keepWaypoints of [true,false]){
    const points=[{lat:37,lng:-119},{lat:37.01,lng:-119}].slice(0,n),doc={points,checkpoints:[{...points[0],name:'Spring'}]};
    let saved;
    const ctx={...helpers,doc,keepWaypoints,routingBusy:false,editorAnchors:()=>doc.points,
      joinedWaypoints:()=>doc.checkpoints,focused:0,tools:{getScene3D:()=>null},map:{getCenter:()=>points[0],getZoom:()=>12,_ml:{getCanvas:()=>({focus(){ctx.focused++;}})}},lockedStretch:()=>null,
      remember(){},markNewLegs(){},noteEdit(){},toast:assert.fail,render(save=true){if(save)saved=structuredClone(doc);}};
    await runInNewContext(edit+remove+'deleteAnchor(0,{keepWaypoints})',ctx);
    assert.equal(saved.points.length,n-1);
    assert.deepEqual(saved.checkpoints,keepWaypoints?[{...points[0],name:'Spring',guide:false}]:[]);
  }
});

test('the action bar deletes the tapped point or selected legs and disables only their waypoint guides',async()=>{
  const {readFileSync}=await import('node:fs'),{runInNewContext}=await import('node:vm');
  const helpers=await import('../public/route-edit.js'),app=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
  const section=(start,end)=>app.slice(app.indexOf(start),app.indexOf(end,app.indexOf(start)));
  const handler=section("$('segment-actions').onclick=",'const drawings=');
  const edit=section('async function routeEdit(','// In Snap mode'),remove=section('async function deleteAnchor(','// While a route point');
  for(const [anchor,legs,removed] of [[1,[0,1],[1]],[null,[0,1],[0,1]],[null,[1,2],[2]]]){
    const points=[0,1,2,3,4].map(i=>east(i*100)),doc={points,checkpoints:points.map((p,i)=>({...p,name:String(i)}))};
    doc.routing=helpers.routingOf(doc);
    const bar={},event={target:{closest:()=>({dataset:{leg:'delete'}})}};
    const ctx={...helpers,doc,routingBusy:false,event,$:()=>bar,selected:{anchor,legs,current:()=>true},
      planVisible:()=>true,singleImportedLeg:()=>false,loopClosed:()=>false,editorAnchors:()=>doc.routing.anchors,
      joinedWaypoints:p=>doc.checkpoints.filter(w=>helpers.metres(w,p)<1),focused:0,tools:{getScene3D:()=>null},map:{getCenter:()=>points[0],getZoom:()=>12,_ml:{getCanvas:()=>({focus(){ctx.focused++;}})}},
      lockedStretch:()=>null,api:async()=>null,closePointMenu(){},remember(){},markNewLegs(){},noteEdit(){},toast:assert.fail,render(){}};
    await runInNewContext(edit+remove+handler+"$('segment-actions').onclick(event)",ctx);
    assert.deepEqual(doc.routing.anchors,points.filter((_,i)=>!removed.includes(i)));
    assert.equal(ctx.focused,1); // focus stays on the map once the bar hides
    assert.deepEqual(doc.checkpoints.map(w=>w.guide),points.map((_,i)=>removed.includes(i)?false:undefined));
  }
});
