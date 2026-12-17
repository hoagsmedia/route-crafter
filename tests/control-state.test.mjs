import test from 'node:test';
import assert from 'node:assert/strict';
import {hasUnsavedChanges} from '../public/route-edit.js';
import {closeMapPopovers,installControlHints,onNextFrame,installThemeChoices,installToolRoller,installToast} from '../public/control-state.js';

test('a burst of edits compares only the latest geometry on the next frame',()=>{
  const frames=[],results=[],saved={points:[{lat:1,lng:2}]};
  const compare=onNextFrame(doc=>results.push(hasUnsavedChanges(doc,saved)),callback=>frames.push(callback));
  compare({points:[]});compare(saved);
  assert.equal(frames.length,1);assert.deepEqual(results,[]);
  frames.shift()();assert.deepEqual(results,[false]);
  compare({points:[]});frames.shift()();assert.deepEqual(results,[false,true]);
});

test('disabled hints require a short single-finger tap with less than 10 px of travel',()=>{
  const listeners={},hints=[];
  let dragging=false;
  const control={disabled:true,isConnected:true,dataset:{reason:'Add a point'},closest:selector=>selector==='[data-reason]'||dragging?control:null};
  installControlHints(reason=>hints.push(reason),{addEventListener:(type,fn)=>{listeners[type]=fn;}});
  const touch=(x,id=0)=>({clientX:x,clientY:0,identifier:id});
  const send=(type,timeStamp,touches,changedTouches=touches)=>listeners[type]({target:control,timeStamp,touches,changedTouches});
  const start=()=>send('touchstart',0,[touch(0)]),end=(x=0,ms=100)=>send('touchend',ms,[],[touch(x)]);
  start();assert.deepEqual(hints,[]);end(9,499);assert.deepEqual(hints,['Add a point']);
  start();end(10);start();end(0,500);
  start();send('touchmove',10,[touch(15)]);end();
  start();dragging=true;send('touchmove',10,[touch(6)]);dragging=false;end(6);
  start();send('scroll',20,[]);end();
  start();send('touchcancel',20,[]);end();
  start();send('touchstart',20,[touch(0),touch(1,1)]);end();
  start();send('touchend',100,[],[touch(0,1)]);
  assert.deepEqual(hints,['Add a point']);
});

test('Escape returns focus to the open map popover’s button, while pointer dismissal leaves focus alone',()=>{
  const controls=['mode','layers'].map(id=>[{setAttribute(key,value){this[key]=value;},focus(){this.focused=true;}},{id,hidden:id==='mode'}]);
  const [[mode],[layers,panel]]=controls;
  assert.equal(closeMapPopovers(controls,{except:panel}),false);
  assert.equal(closeMapPopovers(controls,{restoreFocus:true}),true);
  assert.equal(panel.hidden,true);
  assert.equal(layers['aria-expanded'],'false');
  assert.equal(layers.focused,true);
  assert.equal(mode.focused,undefined);
  panel.hidden=false;layers.focused=false;
  assert.equal(closeMapPopovers(controls),true);
  assert.equal(layers.focused,false);
});

test('the picker and Settings share a selection and one tab stop per group',()=>{
  const group=()=>['auto','light','dark'].map(theme=>({
    dataset:{theme},classList:{toggle(){}},setAttribute(key,value){this[key]=value;},
    focus(){this.focused=true;},click(){this.onclick();}
  }));
  const groups=[group(),group()],draw=installThemeChoices(groups.map(buttons=>({querySelectorAll:()=>buttons})),choice=>draw(choice));
  draw('auto');
  groups[0][2].click();
  for(const buttons of groups){
    assert.deepEqual(buttons.map(b=>b.tabIndex),[-1,-1,0]);
    assert.equal(buttons[2]['aria-checked'],'true');
  }
  groups[1][2].onkeydown({key:'ArrowRight',preventDefault(){}});
  assert.ok(groups[1][0].focused);
  for(const buttons of groups)assert.deepEqual(buttons.map(b=>b['aria-checked']),['true','false','false']);
});

test('only a fresh tap or keyboard click starts the selected tool',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const listeners={},button={addEventListener:(type,fn)=>listeners[type]=fn,setPointerCapture(){}};
  let selection=0;const started=[];
  installToolRoller(button,dir=>selection+=dir,()=>started.push(selection));
  const send=(type,props={})=>listeners[type]({isPrimary:true,pointerId:1,clientX:0,clientY:0,detail:1,preventDefault(){},...props});
  send('pointerdown');send('pointermove',{clientY:-30});send('pointerup',{clientY:-30});
  t.mock.timers.tick(1000);send('click');assert.equal(selection,1);assert.deepEqual(started,[]);
  send('pointerdown');send('pointerup',{clientX:40});send('click');
  send('pointerdown');send('pointercancel');send('click');assert.deepEqual(started,[]);
  send('wheel',{deltaY:20});send('keydown',{key:'ArrowUp'});t.mock.timers.tick(1000);
  assert.equal(selection,3);assert.deepEqual(started,[]);
  send('click',{detail:0});send('pointerdown');send('pointerup');send('click');assert.deepEqual(started,[3,3]);
});

test('tips clear on navigation while replacement messages keep their reading time',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const events=new EventTarget(),box={ownerDocument:{createElement:()=>({})},replaceChildren(){},append(){}};
  const toast=installToast(box,events);
  for(const event of ['pagechange','sheetstate']){
    toast('Tap here',null,{tip:true});events.dispatchEvent(new Event(event));assert.ok(box.hidden);
  }
  toast('Tap here',null,{tip:true});toast('Long error advice. '.repeat(12));
  events.dispatchEvent(new Event('pagechange'));t.mock.timers.tick(5500);assert.equal(box.hidden,false);
  t.mock.timers.tick(15000);assert.ok(box.hidden);
  toast('Saved');t.mock.timers.tick(4499);assert.equal(box.hidden,false);
  t.mock.timers.tick(1);assert.ok(box.hidden);
});
