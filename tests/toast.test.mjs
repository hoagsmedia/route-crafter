import test from 'node:test';
import assert from 'node:assert/strict';
import {installToast} from '../public/control-state.js';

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
