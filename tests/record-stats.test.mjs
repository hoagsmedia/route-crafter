import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import * as nav from '../public/nav.js';

test('Record shows only available measurements as fixes and routes change',()=>{
  const source=readFileSync(new URL('../public/shell.js',import.meta.url),'utf8');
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
  const source=readFileSync(new URL('../public/shell.js',import.meta.url),'utf8');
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
