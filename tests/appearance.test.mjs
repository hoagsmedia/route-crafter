import test from 'node:test';
import assert from 'node:assert/strict';
import {installThemeChoices} from '../public/control-state.js';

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
