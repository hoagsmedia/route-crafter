import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {refreshDemand, reservationClient} from '../cluster/ridb/demand.mjs';

const row = {facility_id:'41', park:'Pines', parent_location:'Forest', inventory_type:'PERMIT', use_type:'Overnight',
  start_date:'2025-07-04', number_of_people:'3', nights:'2 days', attr_fee:'private-fee',
  historical_reservation_id:'private-history', product_id:'private-product', customer_zip:'private-zip',
  order_number:'private-order'};
const july = n => '2025-07-' + String(n).padStart(2,'0');

test('rate limit includes probes and retries, honors Retry-After, bounds failures, and sends only dates and paging', async () => {
  let time = 0;
  const calls = [], outcomes = [429, 502, 200, 200, 503, 503, 503, 503, 503, 403];
  const request = reservationClient('fixture', {now:() => time, wait:async ms => { time += ms; },
    fetcher:async (url, opts) => {
      assert.equal(url.origin + url.pathname, 'https://ridb.recreation.gov/api/v1/reservations');
      assert.deepEqual([...url.searchParams.keys()], ['dateFrom','dateTo','limit','page']);
      assert.equal(url.searchParams.get('dateFrom'), july(1));
      assert.deepEqual(opts.headers, {apikey:'fixture'});
      assert.equal(opts.redirect,'error');
      assert.equal(url.searchParams.get('limit'), calls.length < 3 ? '1' : '1000');
      assert.equal(url.searchParams.get('page'), calls.length < 3 ? '0' : '1');
      calls.push(time);
      const status = outcomes.shift();
      return new Response('{"data":[]}', {status, headers:status === 429 ? {'Retry-After':'3'} : {}});
    }});
  await request(july(1),0,1);
  await request(july(1),1);
  assert.deepEqual(calls, [0,3000,5000,5200]);
  await assert.rejects(request(july(1),1), /Stopped/);
  await assert.rejects(request(july(1),1), /403/);
  assert.equal(calls.length,10);
});

test('probe finds newest published day, resumes a failed backfill and persists only aggregates', async t => {
  const dir = mkdtempSync(join(tmpdir(),'ridb-demand-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'demand.sqlite'), db = new DatabaseSync(file);
  t.after(() => db.close());
  const opts = {today:july(6),windowDays:2}, calls = [];
  let fail = true;
  const request = async (day,page,limit,end) => {
    calls.push([day,page,limit,end]);
    if (limit === 1) { assert.equal(page,0); return {data:day <= july(3) && end >= july(3) ? [row] : []}; }
    if (day === july(3) && page === 1 && fail) throw Error('interrupted');
    // Both source days contain trips starting July 4. Keep source days replayable.
    const data = page < 2 ? [{...row, order_number:row.order_number+page}] : [];
    return day === july(2) ? {data,total_results:2} : {data};
  };
  await assert.rejects(refreshDemand(db,request,opts),/interrupted/);
  const state = () => ({...db.prepare('SELECT lastPulled,latestWithData,probedOn FROM demand_state').get()});
  assert.deepEqual(state(),{lastPulled:july(2),latestWithData:july(3),probedOn:july(6)});
  assert.ok(calls.filter(c=>c[2]===1).length<=6);
  assert.ok(calls.some(([from,,limit,to])=>limit===1&&from<to));
  assert.deepEqual(calls.filter(c=>c[0]===july(2)).map(c=>c[1]),[0,1]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM demand').get().n,1);
  fail = false;
  await refreshDemand(db,request,opts);
  calls.length = 0;
  await refreshDemand(db,request,opts);
  assert.deepEqual(calls.filter(c=>!c[2]).map(c=>c.slice(0,2)),[[july(3),0],[july(3),1],[july(3),2]]);
  assert.equal(state().lastPulled,july(3));
  const stored = db.prepare('SELECT * FROM demand ORDER BY pulled').all().map(r=>({...r}));
  assert.deepEqual(stored,[2,3].map(n=>({pulled:july(n),facility:'41',date:july(4),inventory_type:'PERMIT',
    use_type:'Overnight',park:'Pines',parent_location:'Forest',reservations:2,people:6,nights:4})));
  for (const f of readdirSync(dir)) assert.doesNotMatch(readFileSync(join(dir,f)).toString('latin1'),
    /private-|historical_reservation_id|order_number|attr_fee|customer_zip|product_id/);

  const broken = async (day,page,limit) => limit === 1 ? {data:[row]} : {data:page === 0 ? [row] : [],meta:{total:3}};
  await assert.rejects(refreshDemand(db,broken,{today:july(3)}),/advertised total/);
  await assert.rejects(refreshDemand(db,async()=>({data:[row]}),{today:july(3)}),/repeated/);
  assert.deepEqual(stored,db.prepare('SELECT * FROM demand ORDER BY pulled').all().map(r=>({...r})));
});

test('an empty probe is bounded and leaves the first backfill available when publication resumes',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const days=[];
  await refreshDemand(db,async(day,page,limit)=>{
    assert.equal(limit,1);
    assert.equal(page,0);
    days.push(day);
    return {data:[]};
  },{today:july(3)});
  assert.equal(days.length,25);
  assert.equal(new Set(days).size,25);
  assert.deepEqual({...db.prepare('SELECT lastPulled,latestWithData FROM demand_state').get()},
    {lastPulled:null,latestWithData:null});
  const campsite={...row,inventory_type:'CAMPING',nights:'0:00:00',start_date:'Fri, 04 Jul 2025 00:00:00 GMT'};
  await refreshDemand(db,async()=>({data:[row,campsite],METADATA:{RESULTS:{TOTAL_COUNT:2}}}),
    {today:july(3),windowDays:1});
  assert.deepEqual(db.prepare('SELECT date,inventory_type,nights FROM demand ORDER BY inventory_type').all()
    .map(r=>[r.date,r.inventory_type,r.nights]),[[july(4),'CAMPING',0],[july(4),'PERMIT',2]]);
});

test('a 46,231-row day includes the partial final page and counts malformed rows separately', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const warn = t.mock.method(console, 'warn', () => {});
  const total = 46231, pages = [];
  const request = reservationClient('fixture', {wait:async () => {}, fetcher:async url => {
    const page = Number(url.searchParams.get('page')), limit = Number(url.searchParams.get('limit'));
    if (limit === 1) {
      assert.equal(page,0);
      return Response.json({data:[row], total_results:total});
    }
    assert.equal(limit,1000);
    pages.push(page);
    const offset = page * limit;
    assert.ok(offset < total);
    const data = Array.from({length:Math.min(limit,total-offset)}, (_, i) => {
      const index = offset + i;
      return {...row, order_number:String(index), nights:index < 3 ? [' days','',null][index] : '2 days',
        number_of_people:index === total - 1 ? 'bad' : '3'};
    });
    return Response.json({data, total_results:total});
  }});
  await refreshDemand(db,request,{today:july(1),windowDays:1});
  assert.deepEqual(pages,Array.from({length:47},(_,i)=>i));
  assert.deepEqual({...db.prepare('SELECT reservations,people,nights FROM demand').get()},
    {reservations:total-1,people:(total-1)*3,nights:(total-4)*2});
  assert.deepEqual(warn.mock.calls.map(c=>c.arguments[1]),[{day:july(1),skipped:1}]);
});

test('both field spellings aggregate together and an all-invalid replay preserves prior totals and checkpoint',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const camel={FacilityID:41,StartDate:row.start_date,NumberOfPeople:'4',Nights:'3 days',
    InventoryType:'PERMIT',UseType:'Overnight',Park:'Pines',ParentLocation:'Forest'};
  const opts={today:july(3),windowDays:1};
  await refreshDemand(db,async()=>({data:[camel,row],total_results:2}),opts);
  const read=()=>({...db.prepare('SELECT reservations,people,nights FROM demand').get()});
  assert.deepEqual(read(),{reservations:2,people:7,nights:5});
  const state=db.prepare('SELECT * FROM demand_state').get();
  await assert.rejects(refreshDemand(db,async(day,page,limit)=>limit===1?{data:[row]}:{data:[{FacilityID:41}],total_results:1},
    {...opts,today:july(4)}),/zero valid rows/);
  assert.deepEqual(read(),{reservations:2,people:7,nights:5});assert.deepEqual(db.prepare('SELECT * FROM demand_state').get(),state);
});

test('fiscal seed streams CSV totals, supersedes overlapping daily counts and rolls back bad archives',async t=>{
  const {execFileSync}=await import('node:child_process'),{RidbPermits}=await import('../lib/ridb-live.mjs');
  const dir=mkdtempSync(join(tmpdir(),'rc-fiscal-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'demand.sqlite'),db=new DatabaseSync(file);t.after(()=>db.close());
  await refreshDemand(db,async()=>({data:[row],total_results:1}),{today:july(4),windowDays:1});
  execFileSync('python3',['-B','-c',`
import io, pathlib, runpy, sqlite3, sys, zipfile
root = pathlib.Path(sys.argv[1])
db = sqlite3.connect(root / "demand.sqlite")
db.execute("CREATE TABLE fiscal_years(year INTEGER PRIMARY KEY,start TEXT,end TEXT)")
seed = runpy.run_path(sys.argv[2])["seed"]
for bad in (False, True):
    archive = io.BytesIO()
    with zipfile.ZipFile(archive,"w") as z:
        z.writestr("FY.csv", "facilityid,startdate,numberofpeople,nights,park\\n" + ("41,2025-07-04,5,2 days,Pines\\n" if not bad else "41,invalid,6,1 day,Pines\\n"))
    try: seed(db, archive, 2025, root / ("bad" if bad else "good"))
    except ValueError: assert bad
    else: assert not bad
db.close()`,dir,join(import.meta.dirname,'../cluster/ridb/seed-demand.py')]);
  const result=new RidbPermits(dir,db).demand(new URLSearchParams({facility:'41',from:july(4),to:july(4)}));
  assert.equal(result.days.length,1);assert.equal(result.days[0].people,5);assert.equal(result.days[0].reservations,1);
});
