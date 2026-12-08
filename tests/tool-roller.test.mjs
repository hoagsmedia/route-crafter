import test from 'node:test';
import assert from 'node:assert/strict';
import {installToolRoller} from '../public/control-state.js';

test('swipes, wheel and arrows only select a tool, a fresh tap or keyboard click starts it',t=>{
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
