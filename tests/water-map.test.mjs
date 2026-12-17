import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {installWater,waterSymbol,waterSources,gaugeReading,waterName,longestDryStretch} from '../public/water.js';

test('map groups within 28 px, reflects sure water and readings, and changes detail at zoom 12',async t=>{
  const toggle={},pickers=['ridb','natural','flow'].map(value=>({dataset:{waterSource:value}}));
  const markers=new Set(),settings=new Map([['route-crafter-water','1']]);
  const sources=[
    {id:1,kind:'spring',name:'Pine Spring',lng:0,lat:0,sure:false},
    {id:2,kind:'tap',lng:27,lat:0,sure:true},
    {id:3,kind:'spring',lng:28,lat:0,sure:false},
    {id:4,kind:'gauge',name:'Pine Creek',lng:60,lat:0,flow:12.4,at:new Date().toISOString(),sure:false}
  ];
  const fakes={
    document:Object.assign(new EventTarget(),{getElementById:id=>id==='water-toggle'?toggle:{},querySelectorAll:()=>pickers,createElement:()=>({append(){}})}),
    window:new EventTarget(),
    localStorage:{getItem:k=>settings.get(k),setItem:(k,v)=>settings.set(k,v)},
    L:{layerGroup:()=>({addTo(){return this;},clearLayers(){markers.clear();},removeLayer:m=>markers.delete(m)}),
      divIcon:icon=>icon,marker:(coords,{icon,title})=>({icon,title,bindTooltip(){return this;},bindPopup(){return this;},on(){return this;},
        addTo(){markers.add(this);return this;},remove(){markers.delete(this);}})},
  };
  for(const [name,value] of Object.entries(fakes)){
    const original=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{value,configurable:true});
    t.after(()=>{if(original)Object.defineProperty(globalThis,name,original);else delete globalThis[name];});
  }
  let zoom=11.5,width=.2,scene,move;
  const map={getZoom:()=>zoom,getBounds:()=>({getWest:()=>0,getEast:()=>width,getSouth:()=>0,getNorth:()=>.2}),
    on:(event,fn)=>{move=fn;},latLngToContainerPoint:([y,x])=>({x,y})};
  const queries=[],zooms=[],toasts=[];let changes=0;window.addEventListener('waterchoices',()=>changes++);
  installWater({map,getScene:()=>scene,toast:msg=>toasts.push(msg),api:async path=>{
    const selected=new URL(path,'https://example.test/').searchParams.get('sources').split(',');
    queries.push(selected);zooms.push(Number(new URL(path,'https://example.test/').searchParams.get('zoom')));
    if(scene)throw Error('end 3D request fixture');
    return {sources:sources.filter(w=>w.kind==='gauge'?selected.includes('flow'):w.kind==='spring'?selected.includes('usgs'):selected.includes('osm'))};
  }});
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  await flush();
  assert.deepEqual(pickers.map(p=>p.checked),[true,false,false]);
  pickers[1].checked=true;pickers[1].onchange();await flush();
  assert.equal(markers.size,1);assert.doesNotMatch([...markers][0].icon.html,/water-drop sure/);
  assert.equal([...markers][0].title,'2 water sources (1 sure)');
  assert.match([...markers][0].icon.html,/water-count">2/);
  pickers[2].checked=true;pickers[2].onchange();await flush();
  assert.deepEqual(queries.at(-1),['ridb','osm','usgs']);
  t.mock.timers.enable({apis:['setTimeout']});
  zoom=12;move();t.mock.timers.tick(350);await flush();
  assert.deepEqual(queries.at(-1),['ridb','osm','usgs','flow']);
  assert.equal(markers.size,3);
  const html=[...markers].map(m=>m.icon.html);
  assert.ok(html.some(h=>h.includes('water-drop"')));
  assert.ok(html.some(h=>h.includes('water-wave')&&h.includes('12.4')));
  sources[0].sure=true;move();t.mock.timers.tick(350);await flush();
  assert.ok([...markers].some(m=>m.title==='2 water sources (2 sure)'&&m.icon.html.includes('water-drop sure')));
  // A new response for the same group must replace the old solid marker.
  sources[1].sure=false;move();t.mock.timers.tick(350);await flush();
  assert.ok([...markers].every(m=>!m.icon.html.includes('water-drop sure')));
  const calls=queries.length;document.hidden=true;document.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(15*60000);await flush();assert.equal(queries.length,calls);
  document.hidden=false;document.dispatchEvent(new Event('visibilitychange'));await flush();
  assert.equal(queries.length,calls+1);
  t.mock.timers.tick(15*60000);await flush();assert.equal(queries.length,calls+2);
  width=.8;move();t.mock.timers.tick(350);await flush();
  assert.deepEqual(queries.at(-1),['ridb','usgs']);
  move();t.mock.timers.tick(350);await flush();
  assert.deepEqual(toasts,['Zoom in for springs, taps and flow.','Zoom in for springs, taps and flow.']);
  width=.2;scene={getBounds:map.getBounds,getZoom:()=>11};move();t.mock.timers.tick(350);await flush();
  assert.equal(zooms.at(-1),12);assert.deepEqual(queries.at(-1),['ridb','osm','usgs','flow']);
  const beforeToggle=changes;
  toggle.checked=false;toggle.onchange();assert.equal(markers.size,0);assert.equal(changes,beforeToggle+1);
});


test('route water follows the layer and checked sources, ignores late results and lists stops in trail order',async()=>{
  const shell=readFileSync(new URL('../public/shell.js',import.meta.url),'utf8');
  const code=shell.slice(shell.indexOf('  let waterRequest='),shell.indexOf("  // The route's permits"));
  const toggle={checked:false},item={points:[{lat:1,lng:1},{lat:1,lng:1.1}]},calls=[];
  const rows=[{kind:'tap',sure:true,name:'Tap',along:300},{kind:'spring',name:'Spring',along:100},
    {kind:'gauge',name:'Creek',flow:0,at:new Date().toISOString(),along:200}];
  let choices=['natural'],box,finish;
  const el=(tag,props,...children)=>({...props,tag,children,append(...kids){this.children.push(...kids);},remove(){box=null;}});
  const scope={detailItem:{item},page:'detail',item,geometryKey:()=>1,waterSources,waterName,waterSymbol,gaugeReading,longestDryStretch,
    formatDistance:v=>v+' m',el,window:new EventTarget(),document:{querySelectorAll:selector=>{
      assert.equal(selector,'[data-water-source]:checked');return choices.map(s=>({dataset:{waterSource:s}}));}},
    $:id=>({'detail-water':box,'water-toggle':toggle,'detail-body':{querySelector:()=>null,append:b=>{box=b;}}})[id],
    ctx:{api:(path,method,{sources})=>{calls.push(sources);return new Promise(resolve=>{finish=()=>resolve({
      sources:rows.filter(w=>w.kind==='gauge'?sources.includes('flow'):sources.includes('osm')),total:1000});});}}};
  const show=runInNewContext(code+';showWater',scope);
  await show(item);assert.deepEqual(calls,[]);assert.ok(!box);
  toggle.checked=true;const first=show(item);assert.deepEqual(calls,['osm,usgs']);
  toggle.checked=false;await show(item);finish();await first;assert.ok(!box);
  toggle.checked=true;choices=['flow'];const live=show(item);finish();await live;
  assert.equal(calls.at(-1),'flow');assert.ok(!JSON.stringify(box).includes('sure water'));
  choices=['natural','flow'];const mixed=show(item);finish();await mixed;
  assert.equal(calls.at(-1),'osm,usgs,flow');
  const stops=box.children.find(child=>child.tag==='ul').children;
  assert.deepEqual(Array.from(stops,row=>row.children[2].textContent.split(' m')[0]),['100','200','300']);
  assert.deepEqual(Array.from(stops,row=>row.children[0].innerHTML.includes('water-drop sure')),[false,false,true]);
  toggle.checked=false;scope.window.dispatchEvent(new Event('waterchoices'));assert.ok(!box);assert.equal(calls.length,3);
});

test('settings disclose monthly USGS springs and area or route requests for OSM and flow',()=>{
  const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
  const settings=html.split('Where map data comes from')[1].split('</details>')[0];
  assert.match(settings,/downloads spring records from USGS monthly/i);
  assert.match(settings,/springs and taps.*download OpenStreetMap data for the area you view or the route/i);
  assert.match(settings,/Water sources and live creek flow on.*USGS gauge readings for tiles/i);
});
