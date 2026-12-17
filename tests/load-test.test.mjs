import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {plan, Phase, stopReason, upload, areaFor, plannerRoute, tiles} from '../scripts/load-test.mjs';
import {validateDocument} from '../lib/geo.mjs';

test('ramp adds devices, keeps existing ones and defaults to reads',()=>{
  const {workload:w,dry} = plan(['--dry-run','--steps','1,5,10']);
  assert.equal(dry,true);
  assert.equal(w.writes,false);
  assert.deepEqual(w.ramp,[
    {total:1,add:1,planner:1,idle:0,recorder:0},
    {total:5,add:4,planner:2,idle:2,recorder:1},
    {total:10,add:5,planner:5,idle:3,recorder:2}
  ]);
  assert.ok(w.streams < 20);
  assert.equal(plan(['--dry-run','--writes']).workload.writes,true);
  for (const args of [['--gap','0'],['--steps','0'],['--steps','5,5'],['--steps','2,1'],['--hold','NaN'],
    ['--streams','21'],['--area','0,0,10,10'],['--base','https://secret@localhost']])
    assert.throws(()=>plan(['--dry-run',...args]));
  assert.throws(()=>plan([]));
});

test('workload reports omit credentials and the public session stays off Tailscale',()=>{
  const env = {RC_BEARER:'private-value'};
  assert.equal(plan(['--dry-run'],env).bearer,undefined);
  const options = plan(['--base','https://public.example.com','--bearer',env.RC_BEARER]);
  assert.equal(options.workload.auth,'bearer');
  assert.ok(!JSON.stringify(options.workload).includes(env.RC_BEARER));
});

test('stop thresholds are strict, with nearest-rank percentiles and separate interactive samples',()=>{
  const atLimit = {count:100,errors:1,interactive:40,slow:2};
  assert.equal(stopReason(atLimit),undefined);
  assert.match(stopReason({...atLimit,count:99}),/errors/);
  assert.match(stopReason({...atLimit,slow:3}),/p95/);
  // Too few samples to judge p95: one cold miss among a few requests does not stop the run.
  assert.equal(stopReason({count:12,errors:0,interactive:12,slow:1}),undefined);
  const p = new Phase({total:10},'hold');
  for (let i=1;i<=100;i++) assert.equal(p.record('shell',200,i*100,100,false,false),undefined);
  for (let i=0;i<38;i++) assert.equal(p.record('snap',200,2000,1,true,false),undefined);
  assert.equal(p.record('snap',200,2001,1,true,false),undefined);
  assert.equal(p.record('snap',200,2001,1,true,false),undefined);
  assert.match(p.record('snap',200,2002,1,true,false),/p95/);
  const {endpoints:{shell},interactiveP95} = p.summary(3);
  assert.deepEqual([shell.p50,shell.p95,shell.p99,interactiveP95],[5000,9500,9900,2001]);
  const e = new Phase({total:1},'hold');
  for (let i=0;i<500;i++) e.record('tile',200,10,0,false,false);
  assert.equal(e.record('tile',500,50,0,false,true),undefined);
  assert.match(e.record('tile',500,50,0,false,true),/errors/);
});

test('lost upload acknowledgement still cleans up exactly the marked synthetic recording',async()=>{
  const {areas:[area]} = plan(['--dry-run']);
  for (const collision of [false,true]) {
    let saved, deleted = false;
    const left = await upload(area,async(path,body)=>{
      const id = path.split('/').at(-1);
      assert.match(id,/^load-/);
      saved = {...validateDocument(body,true),id};
      if (collision) saved.name = 'Existing hike';
      throw Error('lost reply');
    },async(path,{method})=>{
      assert.equal(path,'/api/activities/'+saved.id);
      if (method === 'DELETE') { deleted = true; return {data:{ok:true}}; }
      return {data:saved};
    });
    assert.equal(left,collision ? saved.id : null);
    assert.equal(deleted,!collision);
  }
});

test('dry-run assigns areas round-robin without printing coordinates and requires explicit writes',t=>{
  const dir=mkdtempSync(tmpdir()+'/load-areas-'),file=dir+'/areas.json';
  t.after(()=>rmSync(dir,{recursive:true}));
  const rows=[[10.005,20,10.015,20],[40,30,40.01,30]];
  writeFileSync(file,JSON.stringify(rows));
  const args=['--dry-run','--areas',file];
  const {areas,workload:w,dry}=plan([...args,'--pan','--writes','--autosave']);
  assert.ok(dry&&w.pan&&w.writes&&w.autosave);assert.equal(w.areas,2);
  assert.match(w.saves,/interactive PUT routes/);assert.match(w.warning,/throwaway/);
  assert.match(w.providers,/round-robin/);assert.match(w.tiles,/throughout/);
  assert.ok(!JSON.stringify(w).includes('10.005'));
  assert.deepEqual(Array.from({length:5},(_,i)=>areaFor(areas,i)[0].lat),[10.005,40,10.005,40,10.005]);
  const single=plan(['--dry-run','--area',rows[0].join(',')]);
  assert.deepEqual(single.areas,[areas[0]]);assert.equal(single.workload.autosave,false);assert.equal(single.workload.pan,false);
  assert.throws(()=>plan([...args,'--autosave']),/--writes.*throwaway/);
  assert.throws(()=>plan([...args,'--area',rows[0].join(',')]),/Choose/);
  for (const invalid of ['{','[]','{}','[[1,2,3]]','[[1,2,3,4]]','[[1,2,1.01,null]]','[[1,"2",1.01,2]]']) {
    writeFileSync(file,invalid);assert.throws(()=>plan(args));
  }
});

test('continuous panning starts with the same views then keeps generating distinct requests',()=>{
  const {areas:[[start]]}=plan(['--dry-run']);
  for (const vector of [true,false]) {
    const first=[...tiles(start,vector,false)],pan=tiles(start,vector,true);
    assert.equal(first.length,vector?54:36);
    const requests=Array.from({length:1200},()=>pan.next().value);
    assert.deepEqual(requests.slice(0,first.length),first);
    assert.equal(new Set(requests.map(([,path])=>path)).size,requests.length);
  }
});

test('planner saves keep snapped geometry, update one marked route by version and verify before removal',async()=>{
  const requests=[];
  let saved;
  const draft=plannerRoute(async(label,path,{body,method,action})=>{
    assert.equal(label,'PUT routes/:id');assert.equal(action,true);assert.equal(method,'PUT');
    assert.match(path,/^\/api\/routes\/load-/);assert.match(body.name,/^Synthetic planner /);
    if (!saved) { assert.ok(body.createId);assert.ok(!('baseUpdatedAt' in body)); }
    else {
      assert.equal(body.baseUpdatedAt,saved.updatedAt);assert.ok(!('createId' in body));
      assert.equal(path,requests[0]);assert.equal(body.name,saved.name);
    }
    requests.push(path);
    saved={...validateDocument(body),id:path.split('/').at(-1),updatedAt:'v'+requests.length};
    return saved;
  });
  await draft.save();
  for (const offset of [.01,.02]) {
    const points=[{lat:1,lng:2},{lat:1.005,lng:2.001},{lat:1+offset,lng:2}];
    await draft.save({points});
    assert.deepEqual(saved.points,points);assert.deepEqual(saved.routing.anchors,[points[0],points[2]]);
    assert.deepEqual(saved.routing.legs,[{mode:'snap',points}]);
  }
  const methods=[];
  assert.equal(await draft.cleanup(async(path,{method='GET'})=>{
    assert.equal(path,requests[0]);methods.push(method);return {data:method==='GET'?saved:{ok:true}};
  }),null);
  assert.deepEqual(methods,['GET','DELETE']);
});

test('a planner retries a lost creation reply with the same receipt until confirmed',async()=>{
  const attempts=[];
  const draft=plannerRoute(async(label,path,{body})=>{
    attempts.push({path,body});
    if(attempts.length===1)return undefined; // Committed, but the reply was lost.
    return {id:path.split('/').at(-1),name:body.name,updatedAt:'v1'};
  });
  await assert.rejects(draft.save(),/Unconfirmed/);
  await draft.save();
  await draft.save({points:[{lat:1,lng:2},{lat:1.01,lng:2}]});
  assert.ok(attempts[0].body.createId);
  assert.deepEqual(attempts[1],attempts[0]);
  assert.equal(attempts[2].body.baseUpdatedAt,'v1');
  assert.ok(!('createId' in attempts[2].body));
});

test('a lost route creation reply still checks both markers before deletion',async()=>{
  for (const mismatch of [null,'name','id']) {
    let id,name,removed=false;
    const draft=plannerRoute(async(pathLabel,path,{body})=>{id=path.split('/').at(-1);name=body.name;return undefined;});
    await assert.rejects(draft.save(),/Unconfirmed/);
    const left=await draft.cleanup(async(path,{method})=>{
      if (method==='DELETE') {removed=true;return {data:{ok:true}};}
      const data={id,name};if (mismatch) data[mismatch]='different';return {data};
    });
    assert.equal(removed,!mismatch);assert.equal(left,mismatch?id:null);
  }
});
