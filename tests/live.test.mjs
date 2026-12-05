import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {Live} from '../lib/live.mjs';

// A stream as lib/live.mjs sees it: what was written, and whether it is over.
function stream(){const res=Object.assign(new EventEmitter(),{out:'',destroyed:false,writableEnded:false,writableLength:0,writeHead(){},flushHeaders(){},
  write(t){this.out+=t;return true;},end(){this.writableEnded=true;this.emit('close');},destroy(){this.destroyed=true;this.emit('close');}});
  return {req:new EventEmitter(),res};}
const join=(live,room,login,check,s=stream())=>{live.join(room,s.req,s.res,{login,name:login,color:'#1971c2',client:'client-'+login,check,hello:{}});return s;};
const events=s=>s.res.out.trim().split('\n\n').map(e=>({event:e.match(/^event: (.*)$/m)?.[1],data:JSON.parse(e.match(/^data: (.*)$/m)?.[1]||'null')}));

test('live: an access check that fails (the database, mid-heartbeat) ends that stream; it never stops the server or the save',()=>{
  const live=new Live({heartbeat:1e9});let broken=false;
  const a=join(live,'r','a@example.com',()=>{if(broken)throw Error('database is locked');return true;}),b=join(live,'r','b@example.com',()=>true);
  broken=true;const error=console.error;console.error=()=>{};
  try{assert.doesNotThrow(()=>live.recheck(true));assert.doesNotThrow(()=>live.broadcast('r','version',{updatedAt:'x'}));assert.doesNotThrow(()=>live.presence('r'));}
  finally{console.error=error;clearInterval(live.timer);}
  assert.equal(a.res.writableEnded,true);assert.equal(events(a).at(-1).event,'gone');
  assert.equal(live.size,1);assert.ok(events(b).some(e=>e.event==='version'));
});

test('live: a stream that is over without its close being heard is cleared at the next heartbeat, not kept against the limit',()=>{
  const live=new Live({heartbeat:1e9}),lost=join(live,'r','a@example.com',()=>true),here=join(live,'r','b@example.com',()=>true);
  lost.res.destroyed=true;// the connection went away; no 'close' arrived
  live.recheck(true);clearInterval(live.timer);
  assert.equal(live.size,1);
  // The other person sees them leave.
  assert.deepEqual(events(here).filter(e=>e.event==='presence').at(-1).data,[]);
});
