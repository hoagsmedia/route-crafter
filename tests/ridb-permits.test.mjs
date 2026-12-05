import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {refreshDemand} from '../cluster/ridb/demand.mjs';
import {openPlanner} from './support/planner.mjs';

test('authenticated permit endpoints search locally, refresh known IDs, cache, fall back and query bounded demand',async t => {
  const dir = mkdtempSync(join(tmpdir(),'ridb-http-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  cpSync(new URL('./fixtures/ridb/',import.meta.url),dir,{recursive:true});
  Object.assign(process.env,{DATA_DIR:dir,RIDB_DIR:dir,RIDB_API_KEY:'fixture',AUTH_MODE:'development',
    HOST:'127.0.0.1',SOCKET_PATH:'',PROXY_PORT:'',OSM_FIXTURE:new URL('./fixtures/network.json',import.meta.url).pathname});
  const path = table => join(dir,'raw',table+'_API_v1.json');
  const table = name => JSON.parse(readFileSync(path(name))).RECDATA;
  utimesSync(path('PermitEntrances'),new Date(0),new Date(0));
  const [facility] = table('Facilities');
  writeFileSync(path('Facilities'),JSON.stringify({RECDATA:[{FacilityID:'irrelevant',
    FacilityName:'}"{'.repeat(70000),links:[{name:'brace } and quote "'}]},facility],METADATA:{SOURCE:'RIDB',LASTUPDATED:'2026-11-19'}}));
  const entrance = table('PermitEntrances')[0], seen = [];
  let outcome = 'ok';
  t.mock.method(globalThis,'fetch',async (url,opts) => {
    seen.push({url,opts});
    if (outcome==='offline') throw Error('offline');
    return Response.json([{...entrance,PermitEntranceName:'Updated trail',ATTRIBUTES:[{AttributeName:'Rules',
      AttributeValue:'<em>&#65;</em>'+'x'.repeat(650)}],ZONES:[]}]);
  });
  const request = await openPlanner();
  const get = async path => { const r=await request('/api/permits/'+path);return [r.status,JSON.parse(r.bytes)]; };
  const nearby = 'entrances?lat=37&lng=-119&radius=1';
  let [status,data] = await get(nearby);
  assert.equal(status,200);
  assert.deepEqual(data.entrances.map(e=>e.id),['72']);
  const [local] = data.entrances;
  assert.deepEqual({id:local.id, code:local.code, facility:local.facilityName, bookingUrl:local.bookingUrl,
    attributes:local.attributes,zones:local.zones,lastUpdated:local.lastUpdated},
    {id:'72',code:'NW',facility:'Pines Wilderness',bookingUrl:'https://www.recreation.gov/permits/41/registration/detailed-availability',
      attributes:[{name:'Access',value:'Walk & camp'}],zones:[{id:'5',name:'Lakes zone'}],lastUpdated:'2025-06-27'});
  assert.equal((await get('entrances?lat=0&lng=0&radius=100'))[1].entrances.length,0);
  for (const query of ['lat=37&lng=-119&radius=101','lat=&lng=0','lat=91&lng=0'])
    assert.equal((await get('entrances?'+query))[0],400);
  assert.equal((await get('entrances/unknown'))[0],404);
  assert.equal(seen.length,0);
  const result=await request('/api/permit-check',{points:[{lat:37.001,lng:-119}],overnight:true,permitEntry:'72'});
  assert.equal(result.status,200);
  const check=JSON.parse(result.bytes);
  assert.equal(check.sources.recgov,true);assert.equal(check.entryMissing,false);
  assert.deepEqual(check.choices.map(e=>e.id),['72']);assert.ok(check.entry.metres>100&&check.entry.metres<120);
  const detail = 'entrances/72?lat=37&lng=-119&route=my-route';
  const live = (await get(detail))[1];
  assert.equal(live.source,'live');
  assert.equal(live.name,'Updated trail');
  assert.equal(live.attributes[0].value.length,600);
  assert.match(live.attributes[0].value,/^A x/);
  assert.deepEqual(live.zones,[]);
  assert.equal((await get(detail))[1].source,'cache');
  assert.equal(seen.length,1);
  assert.equal(seen[0].url,'https://ridb.recreation.gov/api/v1/permitentrances/72');
  assert.deepEqual(seen[0].opts.headers,{apikey:'fixture'});
  const cache = new DatabaseSync(join(dir,'map-cache.sqlite'));
  cache.prepare('UPDATE ridb_entrances SET fetched=?').run(Date.now()-6*3600000);
  cache.close();
  outcome = 'offline';
  for (let i=0;i<2;i++) {
    const record=(await get(detail))[1];
    assert.equal(record.source,'export');
    assert.equal(record.name,local.name);
  }
  assert.equal(seen.length,2);
  writeFileSync(path('PermitEntranceZones'),JSON.stringify({RECDATA:[{PermitEntranceID:'72',Zone:'Valley'}]}));
  assert.equal((await get(nearby))[1].entrances[0].zones[0].name,'Valley');
  writeFileSync(path('Facilities'), '{"RECDATA":[{"FacilityID":"41"}');
  assert.equal((await get(nearby))[1].entrances[0].facilityName,'Pines Wilderness');
  const demand = 'demand?facility=41&from=2025-07-01&to=2025-10-28';
  assert.equal((await get(demand))[1].available,false);
  const db = new DatabaseSync(join(dir,'demand.sqlite'));
  const row={facility_id:41,start_date:'2025-07-01',inventory_type:'PERMIT',use_type:'Day',park:'Lake',
    parent_location:'Forest',number_of_people:2,nights:'1 day'};
  await refreshDemand(db,async()=>({data:[row],total_results:1}),{today:'2025-07-01',windowDays:1});
  db.exec('BEGIN EXCLUSIVE');
  [status,data]=await get(demand);
  assert.equal(status,503);
  assert.match(data.error,/temporarily unavailable/);
  db.exec('ROLLBACK');
  db.close();
  [status,data]=await get(demand);
  assert.equal(status,200);
  assert.equal(data.lastPulled,'2025-07-01');
  assert.deepEqual(data.days,[{date:'2025-07-01',inventory_type:'PERMIT',use_type:'Day',park:'Lake',parent_location:'Forest',
    reservations:1,people:2,nights:1}]);
  assert.deepEqual((await get(demand.replace('41','42')))[1].days,[]);
  writeFileSync(join(dir,'demand.sqlite'),'unreadable database');
  [status,data]=await get(demand);
  assert.equal(status,503);
  assert.match(data.error,/unreadable/);
  for(const suffix of ['&to=2025-10-29','&to=2025-06-30','&to=2025-02-30',''])
    assert.equal((await get('demand?facility=41&from=2025-07-01'+suffix))[0],400);
});

test('a server without a key serves the export without making an upstream lookup',async t=>{
  const {RidbPermits}=await import('../lib/ridb-live.mjs');
  const cache=new DatabaseSync(':memory:');t.after(()=>cache.close());
  const fetcher=t.mock.fn(()=>{throw Error('Unexpected lookup');});
  const api=new RidbPermits(new URL('./fixtures/ridb/',import.meta.url).pathname,cache,{key:'',fetcher});
  const record=await api.detail('72');
  assert.equal(record.source,'export');
  assert.equal(record.facilityName,'Pines Wilderness');
  assert.equal(fetcher.mock.callCount(),0);
});

test('live entrance failures reuse the export for ten minutes and then retry', async t => {
  const {RidbPermits} = await import('../lib/ridb-live.mjs');
  const dir = new URL('./fixtures/ridb/',import.meta.url).pathname;
  const cache = new DatabaseSync(':memory:');
  t.after(() => cache.close());
  const [entrance] = JSON.parse(readFileSync(join(dir,'raw/PermitEntrances_API_v1.json'))).RECDATA;
  const row = {...entrance,ATTRIBUTES:[],ZONES:[]};
  let time = 0, body;
  const fetcher = t.mock.fn(async () => Response.json(body));
  const api = new RidbPermits(dir,cache,{key:'fixture',fetcher,now:()=>time});
  for (const invalid of [[], [row,row], {RECDATA:[]}, {...row,RECDATA:[row,row]}, [{...row,PermitEntranceID:'other'}]]) {
    body = invalid;
    const calls = fetcher.mock.callCount();
    assert.equal((await api.detail('72')).source,'export');
    time += 10*60000 - 1;
    assert.equal((await api.detail('72')).source,'export');
    assert.equal(fetcher.mock.callCount(),calls+1);
    time++;
  }
  for (const valid of [[row],{RECDATA:[row]},row]) {
    body = valid;
    assert.equal((await api.detail('72')).source,'live');
    assert.equal((await api.detail('72')).source,'cache');
    time += 6*3600000;
  }
});

test('Retry-After and fallback backoff cover other entrances and queued requests',async t=>{
  const {RidbPermits}=await import('../lib/ridb-live.mjs');
  const dir=new URL('./fixtures/ridb/',import.meta.url).pathname;
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  let time=Date.UTC(2026,0,1),retry='900',calls=0;
  const api=new RidbPermits(dir,db,{key:'fixture',now:()=>time,fetcher:async()=>{
    calls++;return new Response(null,{status:429,headers:retry?{'retry-after':retry}:{}});
  }});
  const queued=await Promise.all([api.detail('72'),api.detail('73')]);
  assert.ok(queued.every(r=>r.source==='export'));assert.equal(calls,1);
  time+=899999;await api.detail('74');assert.equal(calls,1);
  time++;retry=new Date(time+3000).toUTCString();await api.detail('74');assert.equal(calls,2);
  time+=2999;await api.detail('73');assert.equal(calls,2);
  time++;retry=null;await api.detail('73');assert.equal(calls,3);
  await api.detail('72');assert.equal(calls,3);time+=4000;await api.detail('72');assert.equal(calls,4);
});

test('a recently checked export answers detail without an upstream lookup',async t=>{
  const {RidbPermits}=await import('../lib/ridb-live.mjs');
  const dir=mkdtempSync(join(tmpdir(),'ridb-fresh-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  cpSync(new URL('./fixtures/ridb/',import.meta.url),dir,{recursive:true});
  utimesSync(join(dir,'raw/PermitEntrances_API_v1.json'),new Date(0),new Date(0));
  const now=Date.UTC(2026,0,2),marker=join(dir,'export-checked.json');
  writeFileSync(marker,'{}');
  // The filesystem can record a check partway through the current clock millisecond.
  utimesSync(marker,now/1000,(now+0.5)/1000);
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const fetcher=t.mock.fn(),api=new RidbPermits(dir,db,{key:'fixture',fetcher,now:()=>now});
  assert.equal((await api.detail('72')).source,'export');assert.equal(fetcher.mock.callCount(),0);
});

test('an export read that failed is tried again a minute later, even with the files unchanged',async t=>{
  const {RidbPermits}=await import('../lib/ridb-live.mjs'),dir=mkdtempSync(join(tmpdir(),'ridb-retry-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  cpSync(new URL('./fixtures/ridb/',import.meta.url),dir,{recursive:true});
  const file=join(dir,'raw','PermitEntrances_API_v1.json'),good=readFileSync(file,'utf8'),when=new Date('2026-11-01T00:00:00Z');
  writeFileSync(file,'x'+good.slice(1));utimesSync(file,when,when);
  let now=Date.parse('2026-11-20T00:00:00Z');const api=new RidbPermits(dir,new DatabaseSync(':memory:'),{now:()=>now}),query=new URLSearchParams({lat:'36.58',lng:'-118.29',radius:'100'});
  t.mock.method(console,'error',()=>{});
  assert.equal((await api.nearby(query)).available,false);
  writeFileSync(file,good);utimesSync(file,when,when);// the same size and time: the version is unchanged
  assert.equal((await api.nearby(query)).available,false,'not reread at once');
  now+=61000;assert.equal((await api.nearby(query)).available,true);
});
