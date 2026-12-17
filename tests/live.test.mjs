import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {Live,streamBudget} from '../lib/live.mjs';
import {LiveGroups} from '../lib/live-group.mjs';

const isolated=()=>new Live({heartbeat:1e9,budget:streamBudget()});

// A stream as lib/live.mjs sees it: what was written, and whether it is over.
function stream(){const res=Object.assign(new EventEmitter(),{out:'',destroyed:false,writableEnded:false,writableLength:0,writeHead(status){this.status=status;},flushHeaders(){},
  write(t){this.out+=t;return true;},end(){this.writableEnded=true;this.emit('close');},destroy(){this.destroyed=true;this.emit('close');}});
  return {req:new EventEmitter(),res};}
const join=(live,room,login,check,s=stream())=>{live.join(room,s.req,s.res,{login,name:login,color:'#1971c2',client:'client-'+login,check,hello:{}});return s;};
const events=s=>s.res.out.trim().split('\n\n').map(e=>({event:e.match(/^event: (.*)$/m)?.[1],data:JSON.parse(e.match(/^data: (.*)$/m)?.[1]||'null')}));

test('a failed access check closes only the affected stream and allows saves to continue',()=>{
  const live=isolated();let broken=false;
  const a=join(live,'r','a@example.com',()=>{if(broken)throw Error('database is locked');return true;}),b=join(live,'r','b@example.com',()=>true);
  broken=true;const error=console.error;console.error=()=>{};
  try{assert.doesNotThrow(()=>live.recheck(true));assert.doesNotThrow(()=>live.broadcast('r','version',{updatedAt:'x'}));assert.doesNotThrow(()=>live.presence('r'));}
  finally{console.error=error;clearInterval(live.timer);}
  assert.equal(a.res.writableEnded,true);assert.equal(events(a).at(-1).event,'gone');
  assert.equal(live.size,1);assert.ok(events(b).some(e=>e.event==='version'));
});

test('the heartbeat frees a lost stream even if no close event arrived',()=>{
  const live=isolated(),lost=join(live,'r','a@example.com',()=>true),here=join(live,'r','b@example.com',()=>true);
  lost.res.destroyed=true;// the connection went away; no 'close' arrived
  live.recheck(true);clearInterval(live.timer);
  assert.equal(live.size,1);
  // The other person sees them leave.
  assert.deepEqual(events(here).filter(e=>e.event==='presence').at(-1).data,[]);
});

test('a client that stops reading is disconnected before output can grow unbounded',()=>{
  const live=isolated();clearInterval(live.timer);
  const res=Object.assign(new EventEmitter(),{writableLength:0,destroyed:false,writableEnded:false,writeHead(){},end(){this.writableEnded=true;},
    write(t){this.writableLength+=t.length;},destroy(){this.destroyed=true;this.emit('close');}});
  const conn=live.join('room',new EventEmitter(),res,{login:'a',name:'A',color:'#1971c2',client:'client-1',check:()=>true,hello:{}});
  assert.ok(conn);assert.equal(live.size,1);
  for(let i=0;i<2000&&!res.destroyed;i++)live.broadcast('room','version',{updatedAt:'x'.repeat(200)});
  assert.ok(res.destroyed,'a stream that never drains is closed');assert.equal(live.size,0);
});

test('live limits apply across rooms, independently per login and in total',()=>{
  const live=new Live({maxStreams:101}),ok=()=>true;
  for(let i=0;i<20;i++)assert.equal(join(live,i,'same',ok).res.status,200);
  assert.equal(join(live,20,'same',ok).res.status,429);
  for(let i=20;i<101;i++)assert.equal(join(live,i,String(i),ok).res.status,200);
  assert.equal(join(live,101,'other',ok).res.status,429);
  live.end(0,'done');assert.equal(join(live,101,'other',ok).res.status,200);assert.equal(live.size,101);
  assert.equal(new Live({maxStreams:1}).maxStreams,100);
  assert.equal(new Live({maxStreams:10001}).maxStreams,10000);
  const saved=process.env.LIVE_MAX_STREAMS;
  try{
    delete process.env.LIVE_MAX_STREAMS;assert.equal(streamBudget().maxStreams,2000);
    process.env.LIVE_MAX_STREAMS='345';assert.equal(streamBudget().maxStreams,345);
  }finally{if(saved==null)delete process.env.LIVE_MAX_STREAMS;else process.env.LIVE_MAX_STREAMS=saved;}
});

test('stream totals stay exact through 1000 mixed joins, room endings and repeated close events',()=>{
  const live=isolated(),all=[];let seed=17;
  const pick=n=>Math.floor(((seed=Math.imul(seed,1664525)+1013904223>>>0)/2**32)*n);
  for(let i=0;i<1000;i++){
    const op=pick(10),room=pick(12);
    if(op<5||!all.length){
      const s=stream(),conn=live.join(room,s.req,s.res,{login:String(pick(10)),check:()=>true,hello:{}});
      if(conn)all.push({...s,conn});
    }else if(op===5)live.end(room,'end');
    else{
      const {req,res,conn}=all[pick(all.length)];
      if(op===6)live.close(conn,'closed');
      else if(op===7)req.emit('close');
      else res.emit('close');
      if(op===9){req.emit('close');live.close(conn,'again');}
    }
    const counts=new Map();let total=0;
    for(const set of live.rooms.values())for(const c of set){total++;counts.set(c.login,(counts.get(c.login)||0)+1);}
    assert.equal(live.size,total);assert.deepEqual(live.byLogin,counts);
  }
});

test('broadcast frames once but checks each recipient even after a denial or exception',t=>{
  const live=isolated();let revoked=false,serializations=0,checks=0;
  const first=join(live,'r','first',()=>true),denied=join(live,'r','denied',()=>!revoked);
  const broken=join(live,'r','broken',()=>{if(revoked)throw Error('offline');return true;});
  const last=join(live,'r','last',()=>{checks++;return true;});
  const write=first.res.write;
  first.res.write=function(text){if(text.startsWith('event: version'))revoked=true;return write.call(this,text);};
  t.mock.method(console,'error',()=>{});
  live.broadcast('r','version',{toJSON(){serializations++;return {version:1};}});
  assert.equal(serializations,1);
  for(const s of [first,last])assert.equal(events(s).filter(e=>e.event==='version').length,1);
  for(const s of [denied,broken]){
    assert.equal(events(s).at(-1).event,'gone');assert.ok(!events(s).some(e=>e.event==='version'));
  }
  checks=0;live.recheck(true);assert.equal(checks,1);
  live.broadcast('r','version',{});assert.equal(checks,2);
  assert.deepEqual(events(join(live,'private','blocked',()=>false)).map(e=>e.event),['gone']);
});

test('route and group streams share both limits and release slots once across pools',t=>{
  const db=new DatabaseSync(':memory:'),live=new Live(),groups=new LiveGroups(db,{isMember:()=>true});
  t.after(()=>{groups.close();clearInterval(live.timer);for(const room of live.rooms.keys())live.end(room,'done');db.close();});
  const {id}=groups.create('lead',{}),ok=()=>true;
  const openGroup=()=>{const s=stream();groups.stream('lead',id,s.req,s.res,'client');return s;};
  for(let i=0;i<19;i++)assert.equal(join(live,i,'lead',ok).res.status,200);
  const last=openGroup();assert.equal(last.res.status,200);
  assert.equal(join(live,19,'lead',ok).res.status,429);
  assert.equal(openGroup().res.status,429);
  for(let i=20;i<live.maxStreams;i++)assert.equal(join(live,i,String(i),ok).res.status,200);
  assert.equal(join(live,'extra','other',ok).res.status,429);
  last.req.emit('close');last.res.emit('close');
  assert.equal(join(live,'extra','other',ok).res.status,200);
  assert.equal(openGroup().res.status,429);
  live.end('extra','done');assert.equal(openGroup().res.status,200);
});

test('slow-reader thresholds keep combined unsent bytes within 256 MiB',()=>{
  for(const cap of [2000,10000]){
    const budget=streamBudget(cap),live=new Live({budget});
    clearInterval(live.timer);
    assert.ok(budget.maxUnsent*cap<=256*2**20);
    if(cap===2000)assert.equal(budget.maxUnsent,128*1024);
    const {res}=join(live,'room','reader',()=>true);
    res.writableLength=budget.maxUnsent+1;
    live.recheck(true);assert.ok(res.destroyed);assert.equal(live.size,0);
  }
});

test('linked emails have separate quotas but one presence and command history',t=>{
  const db=new DatabaseSync(':memory:'),groups=new LiveGroups(db,{isMember:()=>true,now:()=>10000});
  const live=isolated(),owner='owner@github',a='one@gmail.com',b='two@gmail.com';
  t.after(()=>{groups.close();db.close();clearInterval(live.timer);});
  const {id}=groups.create(owner,{});
  const start=groups.command(owner,id,{type:'start',commandId:'same'},a);
  assert.equal(start.by,owner);
  assert.equal(groups.command(owner,id,{type:'start',commandId:'same'},b).duplicate,true);
  assert.throws(()=>groups.command(owner,id,{type:'pause'},a),/Too soon/);
  assert.equal(groups.command(owner,id,{type:'pause'},b).by,owner);
  const open=email=>{
    const s=stream();s.req.googleEmail=email;
    return join(live,'linked',owner,()=>true,s);
  };
  for(let i=0;i<20;i++)assert.equal(open(a).res.status,200);
  assert.equal(open(a).res.status,429);
  const other=open(b);
  assert.equal(other.res.status,200);
  assert.ok(events(other).at(-1).data.every(person=>person.login===owner&&person.self));
  live.end('linked','done');
  assert.equal(live.byLogin.size,0);
});
