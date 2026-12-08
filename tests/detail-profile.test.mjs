import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

test('route detail waits for its own elevation response before displaying an estimate',async()=>{
  const source=readFileSync(new URL('../public/shell.js',import.meta.url),'utf8');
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
