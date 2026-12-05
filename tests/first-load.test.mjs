import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {EventEmitter} from 'node:events';
import {startingMapView,deepLinkFit,shouldLocateOnLaunch} from '../public/account.js';

const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
const boot=html.match(/<script id="map-launch">([\s\S]*?)<\/script>/)[1];
function launch(t,options={}){
  t.mock.timers.enable({apis:['setTimeout']});
  const messages=[],root=new EventTarget(),body={busy:'true',setAttribute(name,value){assert.equal(name,'aria-busy');this.busy=value;}};
  root.dataset={};root.classList=new Set();
  const window={plannerBoot:options,webkit:{messageHandlers:{routecrafter:{postMessage:m=>messages.push(m.type)}}}};
  runInNewContext(boot,{window,matchMedia:()=>({matches:!!options.reduceMotion}),document:{body,documentElement:root,querySelector:()=>({})},localStorage:{getItem:()=>'light'},setTimeout,clearTimeout});
  const scene=new EventEmitter();
  scene.style={tileManagers:{}};
  scene.getTerrain=()=>null;
  scene.triggerRepaint=()=>{};
  return {gate:window.firstMap,scene,messages,root,body};
}
function setTiles(scene,states,source='base'){
  scene.style.tileManagers[source]={
    getRenderableIds:()=>states.filter(state=>state==='loaded'),
    getIds:()=>Object.keys(states),
    getTileByID:id=>({state:states[id]})
  };
}
test('only an idle frame with the chosen basemap and its ground releases the cover',async t=>{
  const {gate,scene,messages}=launch(t);
  let ground=false;
  gate.watch(scene,()=>'base',()=>ground);
  scene.emit('idle');
  setTiles(scene,['loaded']);
  scene.emit('idle');
  assert.deepEqual(messages,[]);
  ground=true;
  setTiles(scene,[]);
  scene.emit('idle');
  assert.equal(gate.pending,true);
  setTiles(scene,['loaded','errored']);
  scene.emit('idle');
  assert.equal(gate.pending,true);
  setTiles(scene,['loaded','loaded']);
  scene.emit('idle');
  await gate.revealed;
  assert.deepEqual(messages,['ready']);
  assert.equal(scene.listenerCount('idle'),0);
  t.mock.timers.tick(6000);
  assert.deepEqual(messages,['ready']);
});
test('overlay errors settle while loading overlays and errored terrain still hold the cover',t=>{
  const {gate,scene}=launch(t);
  scene.getTerrain=()=>({source:'dem'});
  gate.watch(scene,()=>'base');
  setTiles(scene,['loaded']);
  setTiles(scene,['loaded','errored'],'dem');
  setTiles(scene,['errored'],'trails');
  scene.emit('idle');
  assert.equal(gate.pending,true);
  setTiles(scene,['loaded'],'dem');
  setTiles(scene,['errored','loading'],'trails');
  scene.emit('idle');
  assert.equal(gate.pending,true);
  setTiles(scene,['errored','loaded'],'trails');
  scene.emit('idle');
  assert.equal(gate.pending,false);
});

test('cover cleanup waits for its opacity transition and clears busy at reveal',async t=>{
  const {gate,root,body}=launch(t);
  gate.reveal();
  assert.equal(body.busy,'false');
  assert.equal(root.classList.has('map-gone'),false);
  root.dispatchEvent(Object.assign(new Event('transitionend'),{propertyName:'opacity',pseudoElement:'::before'}));
  await gate.uncovered;
  assert.equal(root.classList.has('map-gone'),true);
});

test('reduced motion removes the cover immediately',async t=>{
  const {gate,root}=launch(t,{reduceMotion:true});
  gate.reveal();
  assert.equal(root.classList.has('map-gone'),true);
  await gate.uncovered;
});

test('explicit links always fit and animate only after reveal',()=>{
  assert.deepEqual(deepLinkFit(true),{animate:false});
  assert.deepEqual(deepLinkFit(false),{animate:true});
});

test('only a first launch without a camera or explicit destination locates',()=>{
  assert.equal(shouldLocateOnLaunch(null,null,null,''),true);
  for(const args of [[{},null,null,''],[null,{},null,''],[null,null,'route-id',''],[null,null,null,'#hike/abc'],[null,null,null,'#navigate']]){
    assert.equal(shouldLocateOnLaunch(...args),false);
  }
});

test('offline or stalled modules reveal exactly once at six seconds',async t=>{
  const {gate,scene,messages,root}=launch(t,{night:true});
  assert.equal(root.dataset.appearance,'night');
  const stop=gate.watch(scene,()=>'base');
  stop(); // a replaced scene must never complete the new view
  setTiles(scene,['loaded']);
  scene.emit('idle');
  t.mock.timers.tick(5999);
  assert.equal(gate.pending,true);
  t.mock.timers.tick(1);
  await gate.revealed;
  gate.reveal();
  assert.equal(root.classList.has('map-shown'),true);
  assert.deepEqual(messages,['ready']);
});

test('a saved terrain camera takes precedence and initializes both renderers at the same place',()=>{
  const flat={lat:4,lng:7,zoom:9},camera={center:[-121,38],zoom:13.25,pitch:62,bearing:-73,base:'mapbox'};
  assert.deepEqual(startingMapView(flat,camera),{view:{center:[38,-121],zoom:14.25,bearing:-73},camera});
});
test('older flat views open north-up and corrupt cameras fall back to the next valid view',()=>{
  const flat={lat:1,lng:2,zoom:12};
  assert.deepEqual(startingMapView(flat,{center:[0,999]}),{view:{center:[1,2],zoom:12,bearing:0},camera:null});
  assert.equal(startingMapView({...flat,bearing:57},null).view.bearing,57);
  assert.deepEqual(startingMapView({lat:100,lng:0,zoom:8},null),{view:null,camera:null});
});
