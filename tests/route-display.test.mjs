import {test} from 'node:test';
import assert from 'node:assert/strict';
import {backgroundPresentation,backgroundRouteEntries,editingRoute,ownerName,routeStyle,trailheadTags} from '../public/route-display.js';
import {initials} from '../public/live-group-core.js';

test('sheet and page transitions enter and leave map editing immediately',()=>{
  const plan={page:'plan',sheet:'peek'},doc={id:'ridge'};
  assert.ok(editingRoute(doc,'plan',plan,null));
  assert.ok(!editingRoute(doc,'routes',plan,null));
  assert.ok(!editingRoute(doc,'plan',{...plan,sheet:'closed'},null));
  assert.ok(!editingRoute(doc,'plan',{...plan,page:'detail'},null));
  assert.ok(!editingRoute(doc,'plan',plan,{id:'recording'}));
  const shared={...doc,sharedBy:'owner'};
  assert.ok(!editingRoute(shared,'plan',plan,null));
  assert.ok(editingRoute({...shared,canEdit:true,_editing:'my-line'},'plan',plan,null));
  assert.ok(editingRoute({...shared,canSuggest:true},'plan',plan,null));
});

test('only the open editor gets handles, including while working on a co-planning line',()=>{
  const doc={id:'ridge',color:'#98446b',_editing:'my-line'};
  const shared={...doc,sharedBy:'alex'};
  assert.deepEqual(routeStyle(doc,doc,null),{state:'edited',color:doc.color,casing:'#e4f2a4'});
  assert.equal(routeStyle(shared,doc,null).state,'background','route IDs are scoped to the owner');
  assert.deepEqual(routeStyle(shared,null,{...shared}),{state:'selected',color:doc.color,casing:'#ffffff'});
  assert.equal(routeStyle(doc,null,shared).state,'background');
  assert.equal(routeStyle(doc,null,null).state,'background','closing the planner clears editing');
  const draft={};
  assert.equal(routeStyle(draft,draft,null).state,'edited');
  assert.equal(routeStyle({},draft,null).state,'background','two unsaved routes have no matching ID');
});

test('background colours depend on ownership and theme, including drafts and custom-coloured routes',()=>{
  const mine={color:'#c2255c',draft:true},shared={...mine,sharedBy:'owner'};
  for(const [theme,own,blue,casing] of [
    ['light','#2f6b4f','#2f6fb3','#e4f2a4'],['dark','#85c69b','#4778b2','#182a23'],['night','#101010','#7b7b7b','#e5e5e5'],
  ]){
    assert.deepEqual(routeStyle(mine,null,null,theme),{state:'background',color:own,casing});
    assert.deepEqual(routeStyle(shared,null,null,theme),{state:'background',color:blue,casing});
    assert.equal(routeStyle(shared,null,shared,theme).color,shared.color);
  }
});

test('background strokes use live main and co-planning geometry and open the matching library entry',()=>{
  const main=[{lat:1,lng:2},{lat:3,lng:4}],branch=[main[1],{lat:5,lng:6}];
  const doc={id:'ridge',points:branch,_editing:'side',_main:{points:main},
    routing:{anchors:branch,legs:[]},lines:[{id:'side',routing:{anchors:[],legs:[]}}]};
  const saved={id:'ridge',points:main.toReversed()},shared={...saved,sharedBy:'pat'};
  const entries=backgroundRouteEntries(doc,[saved],[shared],null,null);
  assert.equal(entries.length,2);
  assert.equal(entries[0].item,saved);
  assert.deepEqual(entries[0].route.points,main);
  assert.deepEqual(entries[0].planningLines,[branch]);
  assert.equal(entries[1].item,shared);
  assert.equal(backgroundRouteEntries({...doc,sharedBy:'pat'},[saved],[shared],null,null)[0].item,shared);
  const [local]=backgroundRouteEntries(doc,[],[],null,null);
  assert.equal(local.item,local.route);
  for(const [edited,selected] of [[doc,null],[null,saved]])
    assert.deepEqual(backgroundRouteEntries(doc,[saved],[shared],edited,selected).map(e=>e.item),[shared]);
});

test('saved routes draw their co-planning lines in the background',()=>{
  const a={lat:1,lng:2},b={lat:3,lng:4},c={lat:5,lng:6};
  const shared={id:'r',sharedBy:'pat',points:[a,b],lines:[{id:'l',routing:{anchors:[b,c],legs:[{points:[b,c]}]}}]};
  const [entry]=backgroundRouteEntries({points:[]},[],[shared],null,null);
  assert.deepEqual(entry.planningLines,[[b,c]]);
  assert.equal(entry.live,undefined);
});

test('a hike preview, trim, viewed hike or full-screen playback fades routes and suppresses tags',()=>{
  const hike={id:'hike'},preview={item:hike,activity:true};
  for(const args of [[null,preview,null,false],[null,null,hike,false],[null,null,null,true]])
    assert.deepEqual(backgroundPresentation(...args),{opacity:.15,showTags:false});
  assert.deepEqual(backgroundPresentation(null,{item:{},activity:false},null,false),{opacity:.15,showTags:true});
  assert.deepEqual(backgroundPresentation({},null,null,false),{opacity:1,showTags:false});
  assert.deepEqual(backgroundPresentation(null,null,null,false),{opacity:1,showTags:true});
});

test('night route colours retain three distinct lightness levels through the map filter',()=>{
  const own=routeStyle({},null,null,'night'),shared=routeStyle({sharedBy:'pat'},null,null,'night');
  // Grayscale lightness after invert, grayscale, brightness and contrast, before the red tint.
  const level=hex=>{
    const [r,g,b]=hex.slice(1).match(/../g).map(v=>parseInt(v,16)/255);
    return Math.max(0,((1-(.2126*r+.7152*g+.0722*b))*.6-.5)*1.3+.5);
  };
  assert.ok(level(own.color)-level(shared.color)>.25);
  assert.ok(level(shared.color)-level(own.casing)>.20);
});

test('trailhead initials use the display name and fall back to the login',()=>{
  const route={sharedByName:' Éva  Durán ',sharedBy:'sam.west@example.com'};
  assert.equal(initials(ownerName(route)),'ÉD');
  assert.equal(initials(ownerName({...route,sharedByName:'  '})),'SW');
  assert.equal(initials(ownerName({sharedBy:'sam@example.com'})),'SA');
});

test('trailhead tags follow the viewport, reuse buttons, open the current route and release every marker',t=>{
  const listeners=new Map(),markers=new Set();
  let zoom=10,pan=0,created=0,opened;
  const scene={
    on:(type,fn)=>listeners.set(type,fn),off:(type,fn)=>{assert.equal(listeners.get(type),fn);listeners.delete(type);},
    getZoom:()=>zoom,getCenter:()=>({lng:0}),getContainer:()=>({clientWidth:100,clientHeight:50}),
    project:([lng,lat])=>({x:lng-pan,y:lat}),
  };
  class Marker{
    constructor({element,active}){this.button=element;this.active=active;created++;}
    setLngLat(at){this.at=at;return this;}
    addTo(){markers.add(this);return this;}
    remove(){markers.delete(this);}
  }
  globalThis.document={body:{classList:{contains:()=>false}},createElement:tag=>{
    assert.equal(tag,'button');return {style:{setProperty(k,v){this[k]=v;}},setAttribute(k,v){this[k]=v;},set innerHTML(value){assert.fail('names must use textContent');}};
  }};
  t.after(()=>delete globalThis.document);
  const routes=Array.from({length:95},(_,i)=>({id:String(i),sharedBy:'other',points:[{lng:i-44,lat:10},{lng:9,lat:40}]}));
  const tags=trailheadTags(scene,Marker,item=>{opened=item;});
  const entries=list=>list.map(item=>({route:item,item}));
  tags.set(entries([{id:'mine',points:routes[0].points},...routes]));
  assert.equal(markers.size,40);assert.deepEqual([...markers][0].at,[0,10],'offscreen tags do not consume the cap');
  listeners.get('moveend')();assert.equal(created,40);
  const changed={...routes[44],sharedByName:'<Jo> Smith'};
  const saved={...changed,points:[{lng:80,lat:48}]};
  tags.set([{route:changed,item:saved},...entries(routes.slice(45))]);
  const first=[...markers][0];
  assert.equal(created,40);assert.equal(first.button['aria-label'],'Shared by <Jo> Smith');
  first.button.onclick({stopPropagation(){}});assert.equal(opened,saved);assert.deepEqual(first.at,[0,10]);
  pan=45;listeners.get('moveend')();assert.equal(markers.size,6);
  zoom=9.9;listeners.get('moveend')();assert.equal(markers.size,0);
  tags.set(entries(routes),saved);assert.equal(markers.size,1);assert.equal([...markers][0].active(),true);
  tags.set([{route:changed,item:saved},...entries(routes.slice(45))]);assert.equal(markers.size,0);
  zoom=10;listeners.get('moveend')();assert.equal(markers.size,6);
  tags.set([]);assert.equal(markers.size,0);
  tags.set(entries(routes));tags.remove();assert.equal(markers.size,0);assert.equal(listeners.size,0);
});
