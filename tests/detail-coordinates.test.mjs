import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

test('the coordinates row confirms only a successful clipboard write',async()=>{
  const source=readFileSync(new URL('../public/shell.js',import.meta.url),'utf8');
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
