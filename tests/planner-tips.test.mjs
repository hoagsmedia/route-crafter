import test from 'node:test';
import assert from 'node:assert/strict';
import {firstTimeTip,plannerHints,setTips} from '../public/tips.js';

test('introductions respect the tips setting and remember completion on reload',()=>{
  const values=new Map();
  globalThis.localStorage={getItem:key=>values.get(key),setItem:(key,value)=>values.set(key,value)};
  try{
    const tip=firstTimeTip('create-route');
    assert.ok(tip.available());
    setTips(false);assert.equal(tip.available(),false);
    setTips(true);assert.ok(tip.available());
    tip.finish();assert.equal(firstTimeTip('create-route').available(),false);
  }finally{delete globalThis.localStorage;}
});

test('fresh map, dismissal, library, empty planner and first point show only their own hint',()=>{
  const fresh={libraryLoaded:true,editing:false,pointCount:0,savedCount:0};
  const intro={},firstPoint={},dismiss={};
  const draw=plannerHints(intro,firstPoint,dismiss);
  draw({...fresh,libraryLoaded:false});assert.equal(intro.hidden,true);
  draw(fresh);assert.equal(intro.hidden,false);assert.equal(firstPoint.hidden,true);
  draw({...fresh,page:'settings'});assert.equal(intro.hidden,true);
  draw(fresh);dismiss.onclick();draw(fresh);assert.equal(intro.hidden,true);
  const editing={...fresh,page:'plan',editing:true};
  draw(editing);assert.equal(firstPoint.hidden,false);
  draw({...editing,mode:'trace'});assert.match(firstPoint.textContent,/Drag/);
  draw({...editing,mode:'checkpoint'});assert.equal(firstPoint.hidden,true);
  draw({...editing,pointCount:1});assert.equal(firstPoint.hidden,true);
  const loaded=plannerHints(intro,firstPoint,dismiss);
  loaded({...fresh,savedCount:1});assert.equal(intro.hidden,true);
});
