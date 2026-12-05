import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openPlanner} from './support/planner.mjs';
import {createElevationWeather,packForecast} from '../lib/elevation-weather.mjs';
import {externalCache} from '../lib/external.mjs';
import {packCells,validBounds,snapshotForecast,hourIndex,validSnapshot,LAPSE} from '../public/forecast-snapshot.js';
import {monitorServer} from '../public/reachability.js';

const HOUR=3600000,now=Date.parse('2026-11-23T17:40Z'),iso=ms=>new Date(ms).toISOString();
const zone='America/Los_Angeles',gridURL='https://api.weather.gov/gridpoints/SEW/12,34';
// An NWS grid: 10 °C for the next three days from the top of the hour, issued at 17:00Z.
function grid(){
  const field=(uom,value)=>({uom:'wmoUnit:'+uom,values:[{validTime:iso(Math.floor(now/HOUR)*HOUR-HOUR)+'/P3D',value}]});
  return {properties:{updateTime:'2026-11-23T17:00:00+00:00',elevation:{unitCode:'wmoUnit:m',value:100},temperature:field('degC',10),
    apparentTemperature:field('degC',8),windSpeed:field('km_h-1',16.09344),windDirection:field('degree_(angle)',315),skyCover:field('percent',40),probabilityOfPrecipitation:field('percent',20)}};
}
const nws=url=>url.pathname.startsWith('/points/')?{properties:{forecastGridData:gridURL,timeZone:zone}}:grid();
function service(get){
  const calls=[],external=externalCache({now:()=>now,contact:'contact.example',request:async url=>{calls.push(url);return Response.json(await get(url));}});
  return {calls,get:createElevationWeather({db:new DatabaseSync(':memory:'),external,clock:()=>now,sample:async()=>({value:0})})};
}

test('pack forecast: bounds are validated, cells are capped at 64, and each cell carries its hours to the forecast end',async()=>{
  const s=service(nws);
  for(const input of [null,{},{bounds:null},{bounds:{s:47,n:47,w:-121,e:-120}},{bounds:{s:47,n:46,w:-121,e:-120}},{bounds:{s:'47',n:48,w:-121,e:-120}},
    {bounds:{s:40,n:46,w:-121,e:-120}},{bounds:{s:47,n:48,w:-190,e:-120}},{bounds:{s:47,n:48,w:-121,e:NaN}},{bounds:{s:89,n:91,w:0,e:1}}])
    await assert.rejects(packForecast(s.get,input),/Invalid forecast area/);
  assert.equal(s.calls.length,0);
  // A small pack is one cell; a large one is at most an 8 × 8 sample on the 0.05° forecast grid.
  assert.deepEqual(packCells({s:47.001,n:47.01,w:-121.01,e:-121.002}),[{lat:47,lng:-121}]);
  const wide=packCells({s:44,n:48.9,w:-125,e:-120.1});assert.equal(wide.length,64);
  assert.ok(wide.every(c=>Math.abs(c.lat*20-Math.round(c.lat*20))<1e-9&&Math.abs(c.lng*20-Math.round(c.lng*20))<1e-9));
  const snap=await packForecast(s.get,{bounds:{s:47,n:47.12,w:-121.1,e:-121,extra:'dropped'}});
  assert.ok(validSnapshot(snap));assert.equal(snap.v,1);assert.equal(snap.fetchedAt,iso(now));assert.equal(snap.issuedAt,'2026-11-23T17:00:00+00:00');
  assert.deepEqual(snap.bounds,{s:47,n:47.12,w:-121.1,e:-121});assert.equal(snap.lapseRateFPerMeter,LAPSE);
  assert.equal(snap.cells.length,packCells(snap.bounds).length);
  const [c]=snap.cells;
  assert.equal(c.source,'nws_forecast');assert.equal(c.timezone,zone);assert.equal(c.referenceElevationMeters,100);assert.equal(c.start,'2026-11-23T17:00:00.000Z');
  // The grid ends three days on, short of the seven-day horizon: the series ends with it, every field the same length.
  assert.equal(c.hours.temperatureF.length,71);
  for(const k of ['apparentF','windMph','windDirection','precipitationProbability','skyCover'])assert.equal(c.hours[k].length,71);
  assert.deepEqual([c.hours.temperatureF[0],c.hours.apparentF[0],c.hours.windMph[0],c.hours.skyCover[0]],[50,46.4,10,40]);
  // One NWS grid is shared by every cell (the external cache coalesces it).
  assert.equal(s.calls.filter(u=>u.href===gridURL).length,1);
  // No provider at all: an error (the pack is saved without a forecast), not an empty snapshot.
  const down=service(()=>{throw Error('down');});
  await assert.rejects(packForecast(down.get,{bounds:{s:47,n:47.01,w:-121.01,e:-121}}),e=>e.status===503);
});

test('pack forecast endpoint: only a bounded box is accepted, and the reply is the snapshot',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rc-pack-forecast-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'development',HOST:'127.0.0.1',PROXY_PORT:'',SOCKET_PATH:'',NWS_CONTACT:'ops.example'});
  t.mock.method(globalThis,'fetch',async url=>{
    if(url.pathname.startsWith('/points'))return Response.json({properties:{forecastGridData:gridURL,timeZone:zone}});
    const g=grid();for(const f of Object.values(g.properties))if(f.values)f.values[0].validTime=iso(Math.floor(Date.now()/HOUR)*HOUR-HOUR)+'/P2D';
    return Response.json(g);
  });
  const request=await openPlanner(),endpoint='/api/elevation-weather/pack';
  for(const data of [{},{bounds:[47,-121,48,-120]},{bounds:{s:47,n:53,w:-121,e:-120}},{bounds:{s:47,n:47.1,w:-120,e:-121}}])
    assert.equal((await request(endpoint,data)).status,400);
  const response=await request(endpoint,{bounds:{s:47,n:47.02,w:-121.02,e:-121}});
  assert.equal(response.status,200);
  const snap=JSON.parse(response.bytes);assert.ok(validSnapshot(snap));assert.equal(snap.cells[0].hours.temperatureF[0],50);
  assert.ok(snap.cells[0].hours.temperatureF.length>=47);
});

// Two cells 0.1° apart: west at 100 m, east at 600 m. Hourly from 17:00Z, three hours.
const start=Date.parse('2026-11-23T17:00Z');
function cell(lng,referenceElevationMeters,temps,source='nws_forecast'){
  const n=temps.length;
  return {lat:47,lng,source,grid:'SEW/1,1',timezone:zone,referenceElevationMeters,start:iso(start),
    hours:{temperatureF:temps,apparentF:temps.map(t=>t-3),windMph:Array(n).fill(lng<-121?5:15),windDirection:Array(n).fill(180),precipitationProbability:Array(n).fill(10),skyCover:Array(n).fill(50)}};
}
const snapshot=(extra={})=>({v:1,id:'pack-a',fetchedAt:iso(start),bounds:{s:46.95,n:47.05,w:-121.1,e:-120.9},lapseRateFPerMeter:LAPSE,
  cells:[cell(-121.05,100,[50,52,54]),cell(-120.95,600,[44.1,46.1,48.1])],...extra});

test('offline downscaling: lapse rate from the nearest cells, the hour that holds the time, and nothing stale or outside',()=>{
  const list=[snapshot()];
  // On a cell: its own reading, lapse-adjusted to the height asked about.
  let w=snapshotForecast(list,{lat:47,lng:-121.05,elevationMeters:1100,now});
  assert.equal(w.periods[0].temperatureF,Math.round((50-LAPSE*1000)*10)/10);assert.equal(w.periods[0].apparentF,Math.round((47-LAPSE*1000)*10)/10);
  assert.equal(w.periods[0].windMph,5);assert.equal(w.periods[0].source,'nws_forecast');assert.equal(w.periods[0].saved,true);
  assert.equal(w.timezone,zone);assert.deepEqual(w.saved,{id:'pack-a',fetchedAt:iso(start)});
  // The first period is the time asked; later ones start on the saved hours, while they last.
  assert.deepEqual(w.periods.map(p=>p.time),[iso(now),iso(start+HOUR),iso(start+2*HOUR)]);
  // Midway: both cells, each brought to sea level first (equal at sea level here: 50+1.18 and 44.1+7.08 ≈ 51.18).
  w=snapshotForecast(list,{lat:47,lng:-121,elevationMeters:0,now,periods:1});
  assert.ok(Math.abs(w.periods[0].temperatureF-51.2)<0.11);assert.equal(w.referenceElevationMeters,0);
  // Hour selection: 18:59 is still the 18:00 hour; a start a few minutes past is this hour, as online.
  assert.equal(hourIndex(list[0].cells[0],start+2*HOUR-60000),1);
  w=snapshotForecast(list,{lat:47,lng:-121.05,elevationMeters:100,time:iso(start+2*HOUR-60000),now,periods:1});assert.equal(w.periods[0].temperatureF,52);
  w=snapshotForecast(list,{lat:47,lng:-121.05,elevationMeters:100,time:iso(now-20*60000),now,periods:1});assert.equal(w.periods[0].time,iso(now));
  // More than an hour past, beyond the saved hours, a stale snapshot for "now", or outside the area: no forecast offline.
  for(const q of [{time:iso(now-2*HOUR)},{time:iso(start+3*HOUR)},{now:start+5*HOUR},{lat:47.5},{lng:-119},{time:'tomorrow'},{elevationMeters:NaN}])
    assert.equal(snapshotForecast(list,{lat:47,lng:-121.05,elevationMeters:100,now,...q}),null);
  assert.equal(snapshotForecast([],{lat:47,lng:-121.05,elevationMeters:100,now}),null);
  // The most recently saved snapshot holding the hour wins; an older one fills in where the newer has no data.
  const newer=snapshot({id:'pack-b',fetchedAt:iso(start+HOUR),cells:[{...cell(-121.05,100,[60]),start:iso(start+HOUR)}]});
  assert.equal(snapshotForecast([list[0],newer],{lat:47,lng:-121.05,elevationMeters:100,time:iso(start+HOUR),now,periods:1}).saved.id,'pack-b');
  assert.equal(snapshotForecast([list[0],newer],{lat:47,lng:-121.05,elevationMeters:100,now,periods:1}).saved.id,'pack-a');
});

test('snapshot validation and bounds',()=>{
  assert.ok(validSnapshot(snapshot()));
  for(const bad of [null,{...snapshot(),v:2},{...snapshot(),cells:[]},{...snapshot(),bounds:{s:0,n:0,w:0,e:1}},{...snapshot(),cells:[{lat:47}]}])assert.equal(validSnapshot(bad),false);
  assert.equal(validBounds({s:-1,n:4,w:175,e:180}),true);assert.equal(validBounds({s:-1,n:4.1,w:0,e:1}),false);
});

test('the connection banner alone says the weather is a saved forecast, and from when',async t=>{
  t.mock.timers.enable({apis:['setInterval','setTimeout','Date'],now:100000});
  const status={},dismiss={},retry={},banner={hidden:true,querySelector:s=>({'[role=status]':status,'[data-dismiss]':dismiss,'[data-retry]':retry})[s]};
  const win=new EventTarget();let recovered=0;
  Object.assign(globalThis,{window:win,document:{createElement:()=>banner,body:{prepend(){}}}});
  Object.defineProperty(navigator,'onLine',{configurable:true,get:()=>false});
  t.after(()=>{delete navigator.onLine;delete globalThis.window;delete globalThis.document;});
  t.mock.method(globalThis,'fetch',async()=>{throw new TypeError('network');});
  monitorServer(()=>recovered++);
  assert.equal(status.title,"You're offline. Saved offline maps still work.");
  const savedAt='2026-11-23T17:40:00Z',when=new Date(savedAt).toLocaleString([],{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
  dismiss.onclick();assert.equal(banner.hidden,true);
  win.dispatchEvent(new CustomEvent('saved-forecast',{detail:{savedAt}}));
  assert.equal(status.title,`You're offline. Showing saved maps and the forecast saved ${when}.`);
  assert.equal(banner.hidden,false);// a saved forecast now on screen brings a dismissed banner back
  win.dispatchEvent(new CustomEvent('saved-forecast',{detail:{savedAt:null}}));
  assert.equal(status.title,"You're offline. Saved offline maps still work.");
});

// A minimal IndexedDB for the pack store: requests answer on a later turn, and a transaction completes once its
// requests (and any they started) have answered.
function memoryIndexedDB(){
  const dbs=new Map();
  return {open(name){const r={};setImmediate(()=>{
    const fresh=!dbs.has(name);if(fresh)dbs.set(name,new Map());const rows=dbs.get(name);
    r.result={createObjectStore(){},close(){},transaction(){
      const t={};let pending=0;
      const req=read=>{pending++;const q={};setImmediate(()=>{q.result=read();q.onsuccess?.();if(--pending===0)setImmediate(()=>{if(!pending)t.oncomplete?.();});});return q;};
      t.objectStore=()=>({get:id=>req(()=>structuredClone(rows.get(id))),getAll:()=>req(()=>[...rows.values()].map(v=>structuredClone(v))),
        put:v=>{rows.set(v.id,structuredClone(v));return req(()=>v.id);},delete:id=>{rows.delete(id);return req(()=>undefined);}});
      return t;}};
    if(fresh)r.onupgradeneeded?.();r.onsuccess?.();});return r;}};
}
test('the forecast is saved with its pack, a failed forecast only notes it, and it goes with the pack',async t=>{
  const win=new EventTarget();
  Object.assign(globalThis,{window:win,location:{origin:'https://home.example'},indexedDB:memoryIndexedDB(),
    caches:{open:async()=>({match:async()=>undefined,put:async()=>{},keys:async()=>[],delete:async()=>{}})}});
  t.after(()=>{for(const k of ['window','location','indexedDB','caches'])delete globalThis[k];});
  const {downloadPack,listPacks,deletePack,removePackTiles,refreshForecasts,estimateBytes,packTiles,FORECAST_BYTES}=await import('../public/packs.js');
  let forecast=snapshot(),asked=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(url==='/api/elevation-weather/pack'){asked.push(JSON.parse(options.body));return forecast?Response.json(forecast):Response.json({error:'down'},{status:503});}
    return new Response(new Uint8Array(10),{headers:{'content-type':'image/png'}});
  });
  const area={bounds:{s:46.99,n:47.01,w:-121.06,e:-121.04}};
  assert.equal(estimateBytes(packTiles(area,['terrain'])),packTiles(area,['terrain']).length*90000+FORECAST_BYTES);
  const a=await downloadPack({name:'A',area,layers:['terrain'],id:'a'});
  assert.deepEqual(asked,[{bounds:area.bounds}]);assert.deepEqual(a.forecast,forecast);assert.equal(a.forecastMissing,undefined);
  forecast=null;
  const b=await downloadPack({name:'B',area,layers:['terrain'],id:'b'});
  assert.equal(b.forecast,undefined);assert.equal(b.forecastMissing,true);assert.equal(b.failed,0);
  // Removing a pack from the device drops its forecast; deleting it deletes both.
  await removePackTiles('a');let packs=await listPacks();
  assert.equal(packs.find(p=>p.id==='a').forecast,undefined);
  await deletePack('b');packs=await listPacks();assert.deepEqual(packs.map(p=>p.id),['a']);
  // A stale or missing forecast is fetched again for maps on the device (never for removed ones).
  forecast={...snapshot(),fetchedAt:iso(Date.now())};
  const c=await downloadPack({name:'C',area,layers:['terrain'],id:'c'});
  forecast=null;await downloadPack({name:'D',area,layers:['terrain'],id:'d'});
  forecast={...snapshot(),fetchedAt:iso(Date.now()+13*HOUR)};asked=[];
  await refreshForecasts(Date.now()+13*HOUR);
  assert.equal(asked.length,2);
  packs=await listPacks();assert.equal(packs.find(p=>p.id==='a').forecast,undefined);
  for(const id of ['c','d']){const p=packs.find(x=>x.id===id);assert.equal(p.forecast.fetchedAt,forecast.fetchedAt);assert.equal(p.forecastMissing,undefined);}
  assert.equal(packs.find(p=>p.id==='c').bytes,c.bytes);
});
