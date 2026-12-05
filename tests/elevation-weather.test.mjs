import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openPlanner} from './support/planner.mjs';
import {DatabaseSync} from 'node:sqlite';
import {createElevationWeather,weatherGrid} from '../lib/elevation-weather.mjs';
import {externalCache} from '../lib/external.mjs';
import {validateDocument} from '../lib/geo.mjs';
import {hasUnsavedChanges,editableState} from '../public/route-edit.js';
import {mergeRoute} from '../public/route-merge.js';

const HOUR=3600000,now=Date.parse('2026-11-01T07:30Z'),iso=ms=>new Date(ms).toISOString();
const gridURL='https://api.weather.gov/gridpoints/SEW/12,34',zone='America/Los_Angeles';
function grid(temp=10){
  const field=(uom,value)=>({uom:'wmoUnit:'+uom,values:[{validTime:'2026-11-01T00:00:00Z/P2DT3H',value}]});
  return {properties:{elevation:{unitCode:'wmoUnit:m',value:100},temperature:field('degC',temp),windSpeed:field('km_h-1',16.09344),
    windDirection:field('degree_(angle)',315),skyCover:field('percent',0),probabilityOfPrecipitation:field('percent',null)}};
}
function service(get,{db=new DatabaseSync(':memory:'),clock=()=>now}={}){
  const calls=[];
  const external=externalCache({now:clock,contact:'contact.example',request:async(url,options)=>{
    calls.push([url,options]);const data=await get(url);return data instanceof Response?data:Response.json(data);
  }});
  return {db,calls,get:createElevationWeather({db,external,clock,sample:async()=>({value:1100})})};
}
test('NWS coalesces points and grids, retains zero and null, and adjusts each actual terrain height separately',async()=>{
  let clock=now;
  const s=service(url=>url.pathname.startsWith('/points/')?{properties:{forecastGridData:gridURL,timeZone:zone}}:grid(),{clock:()=>clock});
  const [a,b,c]=await Promise.all([s.get(47,-121),s.get(47,-121,100),s.get(47.1,-121,0)]);
  assert.equal(s.calls.length,3);assert.equal(s.calls.filter(([u])=>u.href===gridURL).length,1);
  assert.deepEqual(new Set(s.calls.map(([,o])=>o.headers['User-Agent'])),new Set(['(RouteCrafter, contact.example)']));
  assert.equal(a.grid,'SEW/12,34');assert.equal(a.periods.length,4);assert.equal(a.periods[0].temperatureF,38.2);
  assert.equal(b.periods[0].temperatureF,50);assert.equal(c.periods[0].temperatureF,51.2);
  assert.equal(a.periods[0].windMph,10);assert.ok(a.periods[0].apparentF<38.2);assert.equal(a.periods[0].skyCover,0);
  assert.equal(a.periods[0].precipitationProbability,null);assert.equal(a.periods[2].time,'2026-11-01T09:00:00.000Z');
  clock+=44*60000;await s.get(47,-121);assert.equal(s.calls.length,3);
  clock+=60000;await s.get(47,-121);assert.equal(s.calls.length,4);
});
function hourly(start,end,fn,timezone=zone){
  const hourly={time:[],temperature_2m:[],apparent_temperature:[],wind_speed_10m:[],wind_direction_10m:[],precipitation:[],precipitation_probability:[],cloud_cover:[]};
  for(let ms=start;ms<end;ms+=HOUR){
    const t=fn(ms);hourly.time.push(ms/1000);hourly.temperature_2m.push(t);hourly.apparent_temperature.push(t-2);
    hourly.wind_speed_10m.push(5);hourly.wind_direction_10m.push(new Date(ms).getUTCDate()%2?350:10);
    hourly.precipitation.push(new Date(ms).getUTCDate()%2);hourly.precipitation_probability.push(70);hourly.cloud_cover.push(25);
  }
  return {elevation:200,timezone,hourly};
}
const localHour=new Intl.DateTimeFormat('en-US',{timeZone:zone,hour:'numeric',hourCycle:'h23'});
function archive(url){
  assert.equal(url.hostname,'archive-api.open-meteo.com');const q=url.searchParams;
  assert.equal(q.get('timeformat'),'unixtime');assert.equal(q.get('timezone'),'auto');
  const start=Date.parse(q.get('start_date')),end=Date.parse(q.get('end_date'))+24*HOUR;
  return hourly(start,end,ms=>Number(localHour.format(ms))+new Date(ms).getUTCFullYear()-2016);
}
test('normals average ten years by civil month/hour, cross midnight, and survive a cold service restart',async()=>{
  // April UTC, still March by the trail. The next hour starts April there.
  const at='2027-04-01T06:30:00Z',s=service(archive);
  const [w,high]=await Promise.all([s.get(47.001,-121,200,at),s.get(47.002,-121,1200,at)]);
  assert.equal(w.source,'historical_monthly_avg');assert.equal(w.month,3);assert.equal(w.firstYear,2016);assert.equal(w.lastYear,2025);
  assert.deepEqual(w.periods.map(p=>p.temperatureF),[27.5,4.5,5.5,6.5]);assert.equal(high.periods[0].temperatureF,15.7);
  assert.ok(w.periods[0].windDirection<2||w.periods[0].windDirection>358);assert.ok(Math.abs(w.periods[0].precipitationProbability-50)<3);
  assert.equal(s.calls.length,20);assert.equal(s.db.prepare('SELECT count(*) AS n FROM weather_normals').get().n,2);
  const restart=service(()=>{throw Error('offline');},{db:s.db});
  assert.deepEqual(await restart.get(47,-121,200,at),w);assert.equal(restart.calls.length,0);
  // A different cell and month cannot alias the saved profile.
  await assert.rejects(restart.get(47.1,-121,200,at));await assert.rejects(restart.get(47,-121,200,'2027-05-03T10:00Z'));
});
test('overlapping historical grid batches share a decade of data without computing the next strip month',async()=>{
  const s=service(archive),time='2027-04-01T06:30:00Z',cells=[{lat:47.001,lng:-121},{lat:47.002,lng:-121}];
  const [a,b]=await Promise.all([weatherGrid(s.get,{cells,time}),weatherGrid(s.get,{cells,time})]);
  assert.deepEqual(a,b);assert.deepEqual(a.refs[0],a.refs[1]);assert.equal(a.refs[0].source,'historical_monthly_avg');
  assert.equal(a.refs[0].referenceTemperatureF,27.5);
  assert.equal(s.calls.length,11); // one UTC-month time zone lookup, ten local March archives
  assert.deepEqual(s.db.prepare('SELECT month FROM weather_normals').all().map(r=>r.month),[3]);
  await weatherGrid(s.get,{cells,time:'2027-04-01T06:45:00Z'});assert.equal(s.calls.length,11);
});
test('foreign points, short NWS coverage, and both ends of the rolling forecast window',async()=>{
  const calls=url=>url.hostname.startsWith('archive')?archive(url):url.hostname==='api.open-meteo.com'?
    hourly(now-24*HOUR,now+9*24*HOUR,()=>55):url.pathname.startsWith('/points/')?{properties:{forecastGridData:gridURL,timeZone:zone}}:grid();
  const s=service(calls),end=now+168*HOUR;
  assert.equal((await s.get(15,100,200)).source,'open_meteo_forecast');assert.ok(s.calls.every(([u])=>u.hostname==='api.open-meteo.com'));
  const edge=await s.get(47,-121,200,iso(end-1));
  assert.equal(edge.source,'open_meteo_forecast');assert.equal(edge.periods[1].source,'historical_monthly_avg');
  assert.equal((await s.get(47,-121,200,iso(end))).source,'historical_monthly_avg');
  // The hour just gone still reads the live forecast; older than that is the monthly average.
  assert.equal((await s.get(47,-121,200,iso(now-1))).source,'nws_forecast');assert.equal((await s.get(47,-121,200,iso(now-HOUR))).source,'nws_forecast');
  const past=await s.get(47,-121,200,iso(now-HOUR-1));assert.equal(past.source,'historical_monthly_avg');assert.equal(past.periods[2].source,'nws_forecast');
  assert.equal((await s.get(47,-121,200,iso(now))).source,'nws_forecast');
});
test('rate limits apply across URLs on one provider and retries recover after Retry-After',async()=>{
  let ms=now;const urls=[];
  const fetch=externalCache({now:()=>ms,contact:'',request:async(u,o)=>{
    urls.push(u);if(u.hostname==='api.weather.gov')assert.equal(o.headers['User-Agent'],'(RouteCrafter, no-contact-set)');
    return urls.length===1?new Response('',{status:429,headers:{'retry-after':'90'}}):Response.json({ok:true});}});
  const a=new URL(gridURL),b=new URL(gridURL+'5');
  const twins=await Promise.allSettled([fetch(a),fetch(a)]);assert.ok(twins.every(r=>r.status==='rejected'));assert.equal(urls.length,1);
  ms+=89000;await assert.rejects(fetch(b));await fetch(new URL('https://api.open-meteo.com/v1/forecast'));
  ms+=1000;await fetch(b);await fetch(a);assert.equal(urls.length,4);
});
test('invalid inputs never call providers; route start is validated, undoable and survives concurrent edits',async()=>{
  const s=service(()=>assert.fail());for(const arg of [[0,NaN],[0,0,NaN],[0,0,100,'2026-02-30T12:00Z'],[0,0,100,'2026-01-02T12:00']])await assert.rejects(s.get(...arg));
  assert.equal(s.calls.length,0);
  const base=validateDocument({name:'Ridge',points:[]}),mine=validateDocument({...base,startTime:'2027-01-01T23:00:00-08:00'});
  assert.equal(mine.startTime,'2027-01-02T07:00:00.000Z');assert.equal(editableState(mine).startTime,mine.startTime);
  assert.equal(hasUnsavedChanges(mine,base),true);assert.throws(()=>validateDocument({...mine,startTime:'12:00'}));
  const merged=mergeRoute(base,mine,{...base,name:'Summit'}).doc;assert.equal(merged.startTime,mine.startTime);assert.equal(merged.name,'Summit');
});

test('a truncated archive month is never stored permanently',async()=>{
  const s=service(url=>{const d=archive(url);for(const k of Object.keys(d.hourly))d.hourly[k]=d.hourly[k].slice(0,100);return d;});
  await assert.rejects(s.get(47,-121,200,'2027-03-12T12:00Z'),/Incomplete archive month/);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM weather_normals').get().n,0);
  const retry=service(archive,{db:s.db});assert.equal((await retry.get(47,-121,200,'2027-03-12T12:00Z')).periods.length,4);
});

test('point API accepts only weather inputs, and the route API round-trips the selected instant',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rc-forecast-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'development',HOST:'127.0.0.1',PROXY_PORT:'',SOCKET_PATH:'',NWS_CONTACT:'ops.example'});
  const sources=[];
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    sources.push(url);assert.deepEqual(opts.headers,{'User-Agent':'(RouteCrafter, ops.example)'});
    if(url.pathname.startsWith('/points'))return Response.json({properties:{forecastGridData:gridURL,timeZone:zone}});
    const g=grid();for(const f of Object.values(g.properties))if(f.values)f.values[0].validTime=iso(Date.now()-HOUR)+'/P1D';
    return Response.json(g);
  });
  const request=await openPlanner();
  for(const query of ['lat=&lng=0','lat=0','lat=2&lng=2&elevationMeters=','lat=2&lng=2&time=2025-12-31']){
    assert.equal((await request('/api/elevation-weather?'+query)).status,400);
  }
  const response=await request('/api/elevation-weather?lat=47&lng=-121&elevationMeters=1100&notes=private',null,{cookie:'private'});
  assert.equal(response.status,200);assert.deepEqual(sources.map(u=>u.href),['https://api.weather.gov/points/47.000,-121.000',gridURL]);
  const {periods}=JSON.parse(response.bytes);assert.equal(periods[0].temperatureF,38.2);
  const cell={lat:47,lng:-121},endpoint='/api/elevation-weather/grid';
  for(const data of [{cells:[]},{cells:Array(17).fill(cell)},{cells:[cell,{lat:90,lng:0}]},{cells:[cell],time:'tomorrow'}]){
    assert.equal((await request(endpoint,data)).status,400);
  }
  const batch=await request(endpoint,{cells:[cell,cell,{lat:47.01,lng:-121}],time:periods[1].time});
  assert.equal(batch.status,200);
  const {refs}=JSON.parse(batch.bytes);assert.equal(refs.length,3);assert.deepEqual(refs[0],refs[2]);
  assert.equal(refs[0].referenceTemperatureF,50);assert.equal(refs[0].referenceElevationMeters,100);assert.equal(refs[0].time,periods[1].time);
  assert.equal(sources.length,3); // two distinct NWS point lookups, one shared upstream grid
  const startTime=periods[2].time,route='/api/routes/test-forecast';
  assert.equal((await request(route,{name:'Ridge',points:[],startTime},{},'PUT')).status,200);
  assert.equal(JSON.parse((await request(route)).bytes).startTime,startTime);
});
