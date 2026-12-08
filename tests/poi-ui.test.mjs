import {test} from 'node:test';
import assert from 'node:assert/strict';

// Small DOM surface used by the feature. Data can only enter through text nodes.
class Element extends EventTarget {
  constructor(tag){super();this.tag=tag;this.children=[];this.textContent='';this.style={};this.isConnected=true;
    this.classList={add(){},remove(){}};}
  setAttribute(k,v){this[k]=v;}
  removeAttribute(k){delete this[k];}
  prepend(...nodes){this.children.unshift(...nodes);}
  append(...nodes){this.children.push(...nodes);}
  replaceChildren(...nodes){this.children=nodes;}
  get childElementCount(){return this.children.length;}
  all(){return [this,...this.children.flatMap(c=>c.all())];}
}
const poi={lat:37,lng:-119,name:'High Dome',kind:'peak',elevation:3000};
const trail={name:'Lake Trailhead',lat:37.02,lng:-119.04,distanceKm:4,popularity:5};
const data={permits:{wilderness:['Pines Wilderness'],summary:'Day hike: Whitney Zone permit required',entrances:[]},
  busy:null,popularTimes:{months:[5,...Array(11).fill(0)],busiestWeekday:'Monday'},trailheads:[trail],summit:true};
function setup(){
  globalThis.window=new EventTarget();
  globalThis.document={documentElement:{dataset:{}},createElement:t=>new Element(t)};
}
const texts=el=>el.all().map(n=>n.textContent);
const flush=()=>new Promise(resolve=>setImmediate(resolve));

test('menu caps rows, reanchors, cancels stale reads and keeps offline weather',async t=>{
  setup();
  const {poiMenu}=await import('../public/poi-info.js');
  t.mock.timers.enable({apis:['setTimeout']});
  let calls=0,finish,opened,weatherCalls=0;
  const make=control=>poiMenu({poi,signal:control.signal,api:()=>{calls++;return new Promise(r=>{finish=r;});},
    weather:async()=>{weatherCalls++;return {periods:[{temperatureF:32}]};},open:d=>{opened=d;}});
  const first=new AbortController();make(first);first.abort();t.mock.timers.tick(200);assert.equal(calls,0);assert.equal(weatherCalls,0);
  const second=new AbortController(),stale=make(second);t.mock.timers.tick(200);second.abort();finish(data);await flush();
  assert.equal(stale.all().find(n=>n.textContent==='Details').disabled,true);
  const menu=make(new AbortController());let ready;
  menu.addEventListener('forecast-ready',e=>{ready=e;});
  const ranked={...data,trailheads:[{...trail,name:'Popular trailhead',distanceKm:9},trail]};
  t.mock.timers.tick(200);finish(ranked);await flush();
  assert.equal(ready.bubbles,true);assert.equal(menu.all().filter(n=>n.className==='poi-line').length,3);
  assert.ok(texts(menu).some(s=>s.startsWith('Lake Trailhead · ')));
  menu.all().find(n=>n.textContent==='Details').onclick();assert.equal(opened,ranked);
  document.documentElement.dataset.server='down';
  const offline=make(new AbortController());t.mock.timers.tick(200);await flush();
  assert.equal(calls,2);assert.equal(weatherCalls,3);assert.ok(texts(offline).some(s=>s.includes('°')));
});

test('detail uses standard sections, forecast periods and genuine trailhead actions',async()=>{
  setup();
  const {renderPoi}=await import('../public/poi-info.js');
  const body=new Element('section');let centered,planned,bookmarked,directed;
  renderPoi({poi,data,body,conditions:{periods:[{time:'2026-11-23T12:00Z',temperatureF:36}]},
    bookmark:()=>{bookmarked=true;},directions:()=>{directed=true;},center:t=>{centered=t;},plan:async(...points)=>{planned=points;}});
  const nodes=body.all(),labels=texts(body);
  assert.ok(labels.includes('Weather'));assert.ok(labels.includes('Trailheads near summit'));
  assert.ok(nodes.filter(n=>n.tag==='h3').every(n=>n.className==='group-title'));
  assert.equal(nodes.find(n=>n.className==='stat-tiles').children.length,12);assert.ok(labels.includes('Monday'));
  assert.ok(nodes.every(n=>!n.textContent.includes('Permit reservations')));
  nodes.find(n=>n.className==='row-text').onclick();assert.equal(centered,trail);
  // The figures first (tiles), the actions last: the bar pinned to the pane's bottom edge.
  assert.equal(body.children[0].className,'stat-tiles poi-tiles');
  const bar=body.children.at(-1),[plan,bookmark,directions]=bar.children;
  assert.equal(bar.className,'detail-actions');bookmark.onclick();directions.onclick();assert.ok(bookmarked&&directed);
  await plan.onclick({currentTarget:plan});assert.deepEqual(planned,[trail,poi]);
  assert.ok(nodes.some(n=>n.title==='Plan route from Lake Trailhead'));
});

test('absent data omits whole sections, and a permit entry never offers route planning',async()=>{
  setup();
  const {renderPoi}=await import('../public/poi-info.js'),body=new Element('div');
  renderPoi({body,poi,data:null});
  assert.deepEqual(body.all().filter(n=>n.tag==='h3').map(n=>n.textContent),['Location']);
  const date='2026-11-23',entry={...trail,conditions:[],facilityName:'',url:'https://www.recreation.gov/permits/42'};
  renderPoi({body,poi,data:{...data,trailheads:[],popularTimes:null,permits:{wilderness:[],summary:'',entrances:[entry]},
    busy:{level:'Quiet',onTrailEstimate:0,startingToday:0,next7Days:0,asOf:date,facilityWide:true}}});
  const labels=texts(body);
  assert.ok(labels.includes('Permit entry'));assert.ok(labels.includes('Permit reservations · Facility-wide'));assert.ok(labels.includes('0'));
  assert.ok(labels.includes(new Date(date).toLocaleDateString(undefined,{timeZone:'UTC'})));
  assert.ok(!labels.includes('Plan route'));assert.ok(!labels.includes('Weather'));assert.ok(!body.all().some(n=>n.tag==='a'));
});

test('POI and ranked pins share locations in both views and one cleanup removes both groups',async()=>{
  globalThis.window=new EventTarget();
  globalThis.document={documentElement:{dataset:{}},createElement:t=>new Element(t)};
  const {markPoi}=await import('../public/poi-info.js'),pins=new Set(),groups=new Map();
  class Marker {
    constructor({element}){this.element=element;}
    setLngLat(at){this.at=at;return this;}
    addTo(){pins.add(this);return this;}
    remove(){pins.delete(this);}
  }
  const dispose=markPoi(poi,[trail],{},Marker,{setOverlay:(k,v)=>groups.set(k,v)});
  const markers=groups.get('poi').markers;
  assert.deepEqual([...pins].map(m=>m.at),markers.map(m=>[m.lng,m.lat]));
  assert.deepEqual(markers.map(m=>m.make().title),[poi.name,trail.name]);
  dispose();assert.equal(pins.size,0);assert.equal(groups.get('poi'),null);
});

test('mapped water carries a warning; other points do not',async()=>{
  setup();
  const {renderPoi,waterWarning}=await import('../public/poi-info.js');
  assert.equal(waterWarning('peak'),null);
  for(const kind of ['drinking_water','water_point','spring']){
    const body=new Element('section');
    renderPoi({poi:{...poi,kind},data,body,bookmark(){},directions(){},center(){},plan:async()=>{}});
    assert.equal(body.children[0].className,'poi-warning');assert.match(body.children[0].textContent,/may be dry or unsafe/);
  }
  const body=new Element('section');renderPoi({poi:{...poi,kind:'peak'},data,body,bookmark(){},directions(){},center(){},plan:async()=>{}});
  assert.ok(body.all().every(n=>n.className!=='poi-warning'));
});
