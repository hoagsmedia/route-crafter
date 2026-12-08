import test from 'node:test';
import assert from 'node:assert/strict';
import {permitsAccordion} from '../public/permits.js';

test('entrance picker and disclosure follow unit changes',async()=>{
  globalThis.window=new EventTarget();
  const nodes=[];
  globalThis.document={createElement:()=>{
    const node={append(){},setAttribute(){},classList:{toggle(){}}};
    nodes.push(node);return node;
  }};
  const {setUnits}=await import('../public/units.js');
  const entry={id:'a',name:'Lake',metres:100};
  for(const [units,length] of [['metric','100 m'],['imperial','328 ft']]){
    setUnits(units);nodes.length=0;
    permitsAccordion({entry,choices:[entry]},{route:{},trip:'day',onChange(){}});
    assert.ok(nodes.some(n=>n.textContent==='Lake · '+length));
    assert.ok(nodes.some(n=>n.textContent==='Suggested entrance · Lake · '+length+' from start'));
  }
});

test('read-only permit details show one trip value and explain uncertain requirements',()=>{
  const nodes=[];
  globalThis.document={createElement:tag=>{
    const node={tag,append(){},setAttribute(){}};nodes.push(node);return node;
  }};
  const item={need:'check',permit:'Wilderness entry',reasons:[]};
  permitsAccordion({items:[item]},{route:{trip:'overnight'},trip:'overnight'});
  assert.ok(nodes.some(n=>n.tag==='b'&&n.textContent==='Overnight'));
  assert.ok(!nodes.some(n=>n.textContent==='Day hike'));
  assert.ok(nodes.some(n=>n.className==='permits-sum'&&n.textContent==='1 may be needed'));
  assert.ok(nodes.some(n=>n.className==='permit-need'&&n.textContent==='May be needed'));
  assert.equal(nodes.filter(n=>n.className==='permits-note').length,1);
});
