import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import * as nav from '../public/nav.js';

const source=readFileSync(new URL('../public/shell.js',import.meta.url),'utf8');

test('the coordinates row confirms only a successful clipboard write',async()=>{
  const render=source.match(/^  function coordsRow\(item\)\{[\s\S]*?^  \}/m)[0];
  const el=(tag,props,...children)=>({tag,...props,children,setAttribute(key,value){this[key]=value;}});
  let copied,selected;
  const clipboard={writeText:async text=>{copied=text;}};
  const coordsRow=runInNewContext(render+';coordsRow',{el,ICONS:{copy:'copy',done:'check'},actionIcon:x=>x,
    navigator:{clipboard},document:{createRange:()=>({selectNodeContents:value=>{selected=value;}})},
    window:{getSelection:()=>({removeAllRanges(){},addRange(){}})}});
  const item={points:[{lat:32.5,lng:-117.2}]};
  const row=coordsRow(item),[label,value,copy,status]=row.children;
  assert.equal(row.tag,'div');assert.equal(label.textContent,'Coordinates');assert.equal(copy.tag,'button');
  assert.equal(copy.innerHTML,'copy');assert.equal(status['aria-live'],'polite');
  await row.onclick();assert.equal(copied,'32.50000, -117.20000');
  assert.equal(copy.innerHTML,'check');assert.equal(status.textContent,'Copied');
  clipboard.writeText=async()=>{throw Error('Denied');};
  await row.onclick();assert.equal(copy.innerHTML,'copy');assert.equal(status.textContent,'');
  assert.equal(selected,value);assert.equal(selected.textContent,copied);assert.equal(coordsRow({points:[]}),null);
});

test('route detail waits for its own elevation response before displaying an estimate',async()=>{
  const functions=source.slice(source.indexOf('  function refreshDetailPace('),source.indexOf('  function profileChart('));
  const nodes=new Map(),$=id=>{
    if(!nodes.has(id))nodes.set(id,{replaceChildren(){},closest(){return this;}});
    return nodes.get(id);
  };
  let request,paints=0,profile;
  const scope={$,geometryKey:()=>1,formatElevation:String,profileChart:()=>({}),el:()=>({}),
    fetchProfile:()=>new Promise((resolve,reject)=>{request={resolve,reject};}),
    ctx:{paintRoutePace(element){paints++;element.textContent=profile?'2 h':'≈ 1 h';},
      onRouteProfile(key,value){profile=value;refreshDetailPace();}}};
  const {loadProfile,refreshDetailPace}=runInNewContext(functions+';({loadProfile,refreshDetailPace})',scope);
  const open=()=>{
    nodes.clear();const item={points:[{},{}]};scope.detailItem={item,activity:false};
    return loadProfile(item);
  };
  const first=open(),old=request,second=open();
  refreshDetailPace();assert.equal(paints,0);
  old.resolve({gain:3,loss:0,max:5});await first;assert.equal(paints,0);
  request.resolve({gain:7,loss:2,max:12});await second;
  assert.equal(paints,1);assert.equal($('detail-gain').textContent,'7');
  const offline=open();request.reject(Error('Offline'));await offline;
  assert.equal(paints,2);assert.equal($('detail-time').textContent,'≈ 1 h');
  assert.ok(!$('detail-time').hidden);
  for(const id of ['detail-profile','detail-gain','detail-loss','detail-high'])assert.equal($(id).hidden,true);
  refreshDetailPace();assert.equal(paints,3);
});

test('Record shows only available measurements as fixes and routes change',()=>{
  const update=source.match(/^  function updateNav\(\)\{[\s\S]*?^  \}/m)[0];
  const nodes=new Map();
  const classes={toggle(){}};
  const $=id=>{
    if(!nodes.has(id))nodes.set(id,{classList:classes,nextElementSibling:{},parentElement:{classList:classes}});
    return nodes.get(id);
  };
  let route=null,match=null;
  const scope={$,ctx:{recordingRoute:()=>route},page:'activities',returnLeg:null,lastFix:null,watchRecording:false,
    navMatch:()=>match,formatDistance:String,formatLength:String,formatElevation:String,navIndex:{total:90}};
  const draw=runInNewContext(update+';updateNav',scope);
  const hidden=id=>$('nav-'+id).parentElement.hidden;
  draw();assert.equal($('nav-route-name').textContent,'Free hike');assert.equal($('nav-stats').hidden,true);
  scope.lastFix={accuracy:0};draw();
  assert.equal(hidden('remaining'),true);assert.equal(hidden('offroute'),true);assert.equal(hidden('accuracy'),false);
  assert.equal($('nav-accuracy').textContent,'±0');assert.equal($('nav-stats').hidden,false);
  route={name:'Ridge',distance:90};match={offRoute:0,remaining:0};draw();
  assert.equal(hidden('remaining'),false);assert.equal(hidden('offroute'),false);
  assert.equal($('nav-offroute').textContent,'0');assert.equal($('nav-remaining').textContent,'0');
  match=null;scope.lastFix=null;draw();
  assert.equal($('nav-remaining').nextElementSibling.textContent,'Route length');
  assert.equal(hidden('offroute'),true);assert.equal(hidden('accuracy'),true);
  scope.watchRecording=true;draw();assert.equal($('nav-stats').hidden,true);
  scope.lastFix={accuracy:5};match={offRoute:0,remaining:42,returning:true};draw();
  assert.equal($('nav-stats').hidden,false);assert.equal($('nav-remaining').textContent,'42');
});

test('a live native turn changes Remaining only for the followed route and clears on finish',()=>{
  const matcher=source.match(/^  function navMatch\(d\)\{[\s\S]*?^  \}/m)[0];
  const points=[{lat:37,lng:-119},{lat:37.01,lng:-119}],shared={id:'ridge',sharedBy:'owner',points};
  const scope={...nav,lastFix:{lat:37.002,lng:-119,accuracy:5},navIndex:null,navLast:null,homeIndex:null,homeKey:null,returnLeg:null};
  const match=runInNewContext(matcher+';navMatch',scope),outbound=match(shared).remaining;
  scope.returnLeg={routeId:'shared-owner-ridge',turnaround:{lat:37.006,lng:-119}};
  assert.ok(Math.abs(match(shared).remaining-nav.routeIndex(points).total*.2)<1);
  assert.equal(match({id:'ridge',points}).remaining,outbound);
  assert.ok(match(shared).returning);
  scope.returnLeg=null;
  assert.equal(match(shared).remaining,outbound);
});

test('bulk sharing ignores editor state and Map settings scrolls to the Maps heading',()=>{
  const shell=source,html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
  const bulk=shell.slice(shell.indexOf("selectAction('Share'"),shell.indexOf("selectAction('Export'"));
  assert.ok(bulk.length>100);assert.doesNotMatch(bulk,/\beditor\b|routeLinks/);
  // The button carries the same data-section as its target and comes first in the page.
  const first=html.match(/<[^>]*data-section="maps"[^>]*>/)[0];assert.match(first,/data-open-page/);
  assert.ok(shell.includes('[data-section="${b.dataset.section}"]:not([data-open-page])'));
});
