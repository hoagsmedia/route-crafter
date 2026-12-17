import {test} from 'node:test';
import assert from 'node:assert/strict';
import {merge,UsgsSprings,RidbWater,pickSources,sourceOf,waterIn,waterAlong} from '../lib/water-sources.mjs';
import {fromOSMXML,Networks} from '../lib/network.mjs';
import {DatabaseSync} from 'node:sqlite';
import {parseFlow,UsgsFlow} from '../lib/usgs-flow.mjs';
import {longestDryStretch,visibleWater,waterSources,waterSymbol,waterName,waterCard,waterChoices} from '../public/water.js';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,utimesSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {distance} from '../public/geo.js';

const node=(id,lat,lon,tags)=>({type:'node',id,lat,lon,tags});
const els=[node(1,37.001,-119.001,{natural:'spring',name:'Lost Spring',seasonal:'yes'}),node(2,37.002,-119.0005,{amenity:'drinking_water',drinking_water:'yes'}),
  node(3,37.05,-119.05,{natural:'peak',name:'Not water'}),node(4,37.0005,-119.01,{amenity:'water_point'})];
const networks={calls:0,async get(){this.calls++;return {elements:els};}};

test('springs and taps are read from OpenStreetMap tags; other points are not',()=>{
  assert.deepEqual(sourceOf(els[0]),{id:1,lat:37.001,lng:-119.001,kind:'spring',name:'Lost Spring',seasonal:true,sources:['osm'],sure:false});
  assert.equal(sourceOf(els[1]).drinkable,true);assert.equal(sourceOf(els[2]),null);assert.equal(sourceOf(els[3]).kind,'tap');
});

test('sure taps require positive potable evidence without access, condition or lifecycle restrictions',()=>{
  const tap=tags=>sourceOf(node(1,37,-119,tags));
  for(const tags of [{man_made:'water_tap'},{amenity:'water_point'}]){
    assert.equal(tap(tags).sure,false);assert.equal(waterName(tap(tags)),'Water tap');
    assert.equal(tap({...tags,drinking_water:'yes'}).sure,true);
  }
  const good=tap({amenity:'drinking_water'});
  assert.ok(good.sure);assert.equal(waterName(good),'Drinking water');
  for(const [key,values] of Object.entries({access:['private','no','customers'],drinking_water:['no','conditional','treated','boil'],
    'disused:amenity':['water_point'],'abandoned:foo':['no'],disused:['yes'],abandoned:['yes'],operational_status:['broken'],intermittent:['yes']})){
    for(const value of values){
      const blocked=tap({amenity:'drinking_water',drinking_water:'yes',[key]:value});
      assert.equal(blocked.sure,false,key+'='+value);
      for(const pair of [[good,blocked],[blocked,good]])assert.equal(merge(pair)[0].sure,false);
    }
  }
});

test('OSM downloads include standalone taps and water points',async t=>{
  const nodes=fromOSMXML('<osm><node id="1" lat="37" lon="-119"><tag k="man_made" v="water_tap"/></node></osm>').elements;
  assert.equal(nodes.length,1);assert.equal(sourceOf(nodes[0]).sure,false);
  const before=process.env.OVERPASS_URL;process.env.OVERPASS_URL='https://overpass.test/';
  t.after(()=>{if(before===undefined)delete process.env.OVERPASS_URL;else process.env.OVERPASS_URL=before;});
  let query;t.mock.method(globalThis,'fetch',async(url,{body})=>{query=body.get('data');return Response.json({elements:nodes});});
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  await new Networks(db).get([{lat:37,lng:-119}]);
  assert.match(query,/node\[man_made=water_tap\]/);assert.match(query,/node\[amenity~[^\]]*water_point/);
});

test('a view lists the sources inside it and refuses a view that is too wide',async()=>{
  const r=await waterIn(networks,{west:-119.02,south:36.99,east:-118.99,north:37.01},{sources:['osm']});
  assert.deepEqual(r.sources.map(w=>w.id).sort(),[1,2,4]);
  await assert.rejects(waterIn(networks,{west:-120,south:36,east:-118,north:38},{sources:['osm']}),/Zoom in/);
});

test('water sources within 150 metres appear in route order with distance from the start',async()=>{
  const r=await waterAlong(networks,[{lat:37.0,lng:-119.02},{lat:37.0,lng:-119.0},{lat:37.004,lng:-119.0}],{sources:['osm']});
  assert.deepEqual(r.sources.map(w=>w.id),[4,1,2]);
  assert.ok(r.sources.every((w,i,a)=>w.off<=150&&(!i||w.along>=a[i-1].along)));
});

test('Recreation.gov campgrounds are the default source, read from water.geojson',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'water-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const f=join(dir,'water.geojson');
  writeFileSync(f,JSON.stringify({type:'FeatureCollection',features:[{type:'Feature',geometry:{type:'Point',coordinates:[-119.005,37.003]},properties:{id:'ridb-1',name:'Pine Camp',kind:'campground',seasonal:true,pump:false}}]}));
  const ridb=new RidbWater(f),calls=networks.calls;
  const r=await waterIn(networks,{west:-119.02,south:36.99,east:-118.99,north:37.01},{sources:pickSources(''),ridb});
  assert.deepEqual(r.sources.map(w=>[w.id,w.kind,w.seasonal]),[['ridb-1','campground',true]]);assert.equal(networks.calls,calls,'no map download for campgrounds');
  assert.deepEqual(pickSources('osm,bogus'),['osm']);assert.deepEqual(pickSources('nope'),['ridb']);
});

const nwis=JSON.parse(readFileSync(new URL('./fixtures/usgs/nwis.json',import.meta.url)));
const box={west:-119.009,south:37.001,east:-119.001,north:37.009};
const gauge={id:'flow-10271060',lat:37.005,lng:-119.005,kind:'gauge',name:'Pine Creek Near Bishop',
  flow:0,at:'2026-06-01T16:15:00.000Z',sure:false,sources:['flow']};
const point=(kind,metres,props={})=>({id:kind+metres,kind,lng:-119,lat:37+metres/111195,...props});

test('NHD fixture pages, custom tiles, backoff, partial coverage and empty-file protection',()=>{
  execFileSync('python3',['-B',fileURLToPath(new URL('./fixtures/usgs/check-springs.py',import.meta.url)),
    fileURLToPath(new URL('../cluster/ridb/build-springs.py',import.meta.url))],{stdio:'pipe'});
});

test('NWIS takes the latest valid discharge per station, including zero',()=>{
  const at=Date.parse(gauge.at);
  assert.deepEqual(parseFlow(nwis,at+6*3600000),[gauge]);
  assert.deepEqual(parseFlow(nwis,at+6*3600000+1),[]);
  const negative=structuredClone(nwis.value.timeSeries[0]);negative.values[0].value.at(-1).value='-0.5';
  assert.deepEqual(parseFlow({value:{timeSeries:[negative]}},at),[]);
});

test('flow coalesces requests, filters rounded boxes, expires at 15 minutes and evicts older boxes',async()=>{
  let now=Date.parse(gauge.at);
  const urls=[],flow=new UsgsFlow({capacity:2,now:()=>now,fetch:async(url,{signal})=>{
    urls.push(url);assert.ok(signal instanceof AbortSignal);return Response.json(nwis);
  }});
  const [all,subset]=await Promise.all([flow.within(box),flow.within({...box,south:37.006})]);
  assert.deepEqual(all.sources,[gauge]);assert.deepEqual(subset.sources,[]);assert.equal(all.partial,false);
  assert.equal(urls.length,1);
  assert.equal(urls[0].origin+urls[0].pathname,'https://waterservices.usgs.gov/nwis/iv/');
  assert.deepEqual(Object.fromEntries(urls[0].searchParams),{format:'json',bBox:'-119.25,37.00,-119.00,37.25',parameterCd:'00060',siteStatus:'active',siteType:'ST'});
  now+=899999;await flow.within(box);assert.equal(urls.length,1);
  now++;await flow.within(box);assert.equal(urls.length,2);
  for(const offset of [.25,.5])await flow.within({...box,west:box.west+offset,east:box.east+offset});
  await flow.within(box);assert.equal(urls.length,5);
});

test('timeout and upstream errors leave local water available; flow is opt-in and box-limited',{timeout:2000},async()=>{
  let calls=0,now=Date.parse(gauge.at),abort;
  const flow=new UsgsFlow({now:()=>now,timeout:30,fetch:async(url,{signal})=>{
    calls++;
    return new Promise((resolve,reject)=>{
      abort=signal;
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    });
  }});
  const camp=point('campground',300),ridb={within:()=>[camp]};
  await waterIn(null,box,{ridb,flow});assert.equal(calls,0);
  await assert.rejects(waterIn(null,{...box,north:40},{sources:['flow'],flow}),/Zoom in/);
  const result=await waterIn(null,box,{sources:['flow','ridb'],flow,ridb});
  assert.deepEqual(result.sources.map(w=>[w.id,w.sure]),[[camp.id,false]]);
  assert.ok(!result.partial&&result.flowPending);assert.equal(abort.aborted,false);
  await new Promise(resolve=>abort.addEventListener("abort",resolve,{once:true}));
  await new Promise(setImmediate); // Let the failed request update the backoff cache.
  assert.ok(abort.aborted);
  now+=59999;
  const failed=await flow.within(box);assert.ok(failed.partial&&!failed.pending);assert.equal(calls,1);
  now++;
  await flow.within(box,{waitFor:Promise.resolve()});assert.equal(calls,2);
});

test('flow snapshots include ready tiles, coalesce adjacent views, bound requests and age cached readings',async()=>{
  let calls=0,now=Date.parse(gauge.at)+6*3600000;
  const flow=new UsgsFlow({now:()=>now,fetch:async()=>{calls++;return Response.json(nwis);}});
  assert.equal((await flow.within(box)).sources.length,1);
  const adjacent=await flow.within({...box,east:-118.98},{waitFor:Promise.resolve()});
  assert.deepEqual(adjacent.sources,[gauge]);assert.ok(adjacent.partial);assert.equal(calls,2);
  now++;assert.deepEqual((await flow.within(box)).sources,[]);
  const oversized=await flow.within({west:0,south:0,east:3,north:3});
  assert.ok(oversized.partial);assert.equal(calls,18);
  assert.equal(flow.timeout,4000);
});

test('spring, tap and campground matching radii reflect kind and meaningful spring names',()=>{
  for(const [a,b,d,nameA,nameB,want] of [
    ['spring','spring',74,null,null,1],['spring','spring',76,null,null,2],
    ['spring','spring',149,'Lost Springs','LOST spring',1],['spring','spring',151,'Lost','Lost Springs',2],
    ['spring','spring',120,'Spring','Springs',2],['spring','spring',120,'Unnamed Spring','Unnamed Springs',2],
    ['spring','spring',1,'Upper Deer Spring','Lower Deer Spring',2],['tap','tap',29,null,null,1],['tap','tap',31,null,null,2],
    ['campground','tap',49,null,'Pump',1],['campground','tap',51,null,null,2],
    ['spring','tap',5,'Lost Spring',null,2],['campground','campground',10,null,null,2],['tap','gauge',0,null,null,2],
  ])assert.equal(merge([point(a,0,{name:nameA}),point(b,d,{name:nameB})]).length,want,[a,b,d,nameA,nameB].join(' '));
});

test('merge retains the named spring, unions facts, and lets a campground absorb the tap conservatively',()=>{
  const named=point('spring',30,{sources:['usgs'],name:'Lost Spring'}),osm=point('spring',0,{sources:['osm'],seasonal:true});
  assert.deepEqual(merge([osm,named]),[{...named,sources:['usgs','osm'],seasonal:true,sure:false}]);
  const tap=point('tap',15,{name:'Pump',seasonal:true,pump:true,drinkable:false,sources:['osm']});
  const camp=point('campground',0,{drinkable:true,sources:['ridb']});
  for(const inputs of [[tap,camp],[camp,tap]])assert.deepEqual(merge(inputs),[
    {...camp,sure:false},{...tap,sure:false}
  ]);
  const far=point('tap',60,{sure:true});
  assert.deepEqual(merge([far,camp]).map(w=>[w.id,w.lat,w.sure]),[[camp.id,camp.lat,false],[far.id,far.lat,true]]);
  assert.equal(merge([camp,{...tap,drinkable:true}])[0].sure,false);
  assert.equal(camp.drinkable,true,'file records are never mutated');
  for(const [kind,props,expected] of [['spring',{drinkable:true},false],['tap',{},false],['campground',{sure:true},false],
    ['campground',{seasonal:true},false],['tap',{drinkable:false},false],['gauge',{},false]]){
    assert.equal(merge([point(kind,0,props)])[0].sure,expected);
  }
  assert.equal(sourceOf(node(5,37,-119,{man_made:'water_tap',seasonal:'summer',pump:'manual'})).sure,false);
});

test('USGS point grid filters the box, reuses the parsed file, and reloads on replacement',t=>{
  const dir=mkdtempSync(join(tmpdir(),'springs-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'springs.geojson'),reader=new UsgsSprings(file);
  assert.deepEqual(reader.within(box),[]);
  function write(name,time){
    writeFileSync(file,JSON.stringify({features:[[-119.005,37.005],[-118,38],[-119.001,37.009]].map((coordinates,i)=>({
      geometry:{type:'Point',coordinates},properties:{id:'usgs-'+i,name}
    }))}));utimesSync(file,time,time);
  }
  write('First',100);reader.load();const result=reader.within(box);
  assert.deepEqual(result.map(w=>w.id).sort(),['usgs-0','usgs-2']);assert.ok(result.every(w=>!w.sure));
  assert.equal(result[0].sources,result[1].sources);
  write('Second',100);reader.load();assert.equal(reader.within(box)[0].name,'First');
  write('Second',101);assert.equal(reader.within(box)[0].name,'First');reader.load();assert.equal(reader.within(box)[0].name,'Second');
});

test('map and route combine both spring catalogs and keep a colocated gauge separate',async()=>{
  const spring={...gauge,id:'spring',kind:'spring',name:'Pine Spring',sources:['usgs']};
  const networks={get:async()=>({elements:[node(5,spring.lat,spring.lng,{natural:'spring',seasonal:'yes'})]})};
  const opts={sources:pickSources('flow,usgs,osm'),springs:{within:()=>[spring]},flow:{within:()=>({sources:[gauge]})}};
  for(const r of [await waterIn(networks,box,opts),await waterAlong(networks,[
    {lat:gauge.lat,lng:box.west},{lat:gauge.lat,lng:box.east}],opts)]){
    assert.equal(r.sources.length,2);assert.ok(r.sources.some(w=>w.kind==='gauge'&&!w.sure));
    assert.ok(r.sources.some(w=>w.name==='Pine Spring'&&w.sources.length===2&&w.seasonal&&!w.sure));
  }
});

test('dry stretches include start, interior, end, repeated visits and routes without sure water',()=>{
  const water=(...stops)=>stops.map(along=>({kind:'tap',sure:true,along}));
  assert.equal(longestDryStretch(100,water(70,80)),70);
  assert.equal(longestDryStretch(100,water(12,90)),78);
  assert.equal(longestDryStretch(100,[...water(10,20),{sure:false,along:50}]),80);
  assert.equal(longestDryStretch(100,[{sure:true,kind:'tap',visits:[30,70]}]),40);
  assert.equal(longestDryStretch(100,[gauge,point('spring',0)]),null);
  assert.equal(longestDryStretch(100,[]),null);
});

test('one physical tap on an out-and-back splits both passes at the route’s own distances',async()=>{
  const a=point('tap',0),b=point('tap',1000),tap=node(1,37+400/111195,-119,{amenity:'drinking_water'});
  const r=await waterAlong({get:async()=>({elements:[tap]})},[a,b,a],{sources:['osm']});
  assert.equal(r.sources.length,1);assert.deepEqual(r.sources[0].visits,[400,1600]);
  assert.equal(r.total,distance([a,b,a]));assert.equal(longestDryStretch(r.total,r.sources),1200);
});

test('water choices migrate saved OSM selections and zoom 12 reveals uncertain water and gauges',t=>{
  const saved=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>'["ridb","osm"]'}});
  t.after(()=>{if(saved)Object.defineProperty(globalThis,'localStorage',saved);else delete globalThis.localStorage;});
  assert.deepEqual(waterSources(waterChoices()),['ridb','osm','usgs']);
  for(const w of [gauge,point('spring',0),point('tap',0,{seasonal:true})]){
    assert.equal(!!visibleWater(w,11.99),false);assert.ok(visibleWater(w,12));
  }
  assert.ok(visibleWater(point('spring',0,{name:'Pine Spring'}),11));assert.ok(visibleWater({sure:true},11));
  assert.match(waterSymbol(gauge),/water-wave/);assert.match(waterSymbol({sure:true}),/water-drop sure/);
  assert.doesNotMatch(waterSymbol({sure:false}),/water-drop sure/);
});

test('water cards distinguish reported water and stream flow without listing providers',t=>{
  const saved=globalThis.document;
  globalThis.document={createElement:()=>({children:[],append(...kids){this.children.push(...kids);}})};
  t.after(()=>{if(saved)globalThis.document=saved;else delete globalThis.document;});
  t.mock.method(Date,'now',()=>Date.parse(gauge.at)+45*60000);
  const text=w=>waterCard(w).children.map(child=>child.textContent);
  assert.deepEqual(text(gauge),['Pine Creek Near Bishop · 0 cfs · 45 min ago','Live reading. Creeks can still be unsafe to cross.']);
  assert.equal(text(point('spring',0,{drinkable:true}))[1],'Spring · Tagged drinkable · treat anyway');
  assert.equal(text(point('campground',0))[1],'Campground water · usually on in season');
  assert.equal(text(point('tap',0))[1],'Water tap');
  assert.equal(text(point('tap',0,{sure:true})).at(-1),'May be dry or off. Check before relying on it.');
  assert.equal(text(point('spring',0,{sources:['usgs','osm']})).at(-1),'May be dry. Carry enough to reach sure water.');
});
