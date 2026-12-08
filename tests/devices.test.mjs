import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {Devices} from '../lib/devices.mjs';
const setup=()=>{const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE documents (owner TEXT NOT NULL,id TEXT NOT NULL,kind TEXT,body TEXT,updated TEXT,PRIMARY KEY(owner,id))');
  const insert=db.prepare('INSERT INTO documents VALUES (?,?,?,?,?)');insert.run('me','r1','routes','{}','now');insert.run('me','h1','activities','{}','now');insert.run('friend','r2','routes','{}','now');return db;};

test('a route sent to a phone waits until the app opens there, then is marked saved',()=>{
  const devices=new Devices(setup());
  assert.deepEqual(devices.hello('me',{id:'phone-0001',name:'iPhone'}).pending,[]);
  devices.send('me','phone-0001','r1');
  assert.deepEqual(devices.hello('me',{id:'phone-0001',name:'iPhone'}).pending.map(p=>p.route),['r1']);
  devices.done('me','phone-0001','r1',devices.list('me')[0].sends[0].sent);
  assert.deepEqual(devices.hello('me',{id:'phone-0001'}).pending,[]);
  const [d]=devices.list('me');assert.equal(d.name,'iPhone');assert.ok(d.sends[0].done);
  // Sending again queues it again.
  devices.send('me','phone-0001','r1');assert.deepEqual(devices.hello('me',{id:'phone-0001'}).pending.map(p=>p.route),['r1']);
});

test('only your own devices and your own saved routes can be sent to',()=>{
  const devices=new Devices(setup());devices.hello('me',{id:'phone-0001'});devices.hello('friend',{id:'phone-0002'});
  assert.throws(()=>devices.send('me','phone-0002','r1'),/not signed in/);
  assert.throws(()=>devices.send('me','phone-0001','r2'),/Save the route/);
  assert.throws(()=>devices.send('me','phone-0001','h1'),/Save the route/);
  assert.throws(()=>devices.hello('me',{id:'x'}),/Invalid device/);
  assert.deepEqual(devices.list('friend').map(d=>d.id),['phone-0002']);
  devices.done('friend','phone-0001','r1');devices.forget('friend','phone-0001');assert.equal(devices.list('me').length,1);
});

test('a map area sent on its own carries its bounds and layers, and is checked',()=>{
  const devices=new Devices(setup());devices.hello('me',{id:'phone-0001'});
  const {id}=devices.sendArea('me','phone-0001',{name:'Cuyamaca',bounds:{s:32.9,n:33,w:-116.6,e:-116.5},layers:['topo','terrain']});
  const sent=devices.list('me')[0].sends[0].sent;
  assert.deepEqual(devices.hello('me',{id:'phone-0001'}).pending,[{route:id,sent,area:{name:'Cuyamaca',bounds:{s:32.9,n:33,w:-116.6,e:-116.5},layers:['topo','terrain']}}]);
  devices.done('me','phone-0001',id,sent);assert.deepEqual(devices.hello('me',{id:'phone-0001'}).pending,[]);
  assert.throws(()=>devices.sendArea('me','phone-0001',{bounds:{s:32,n:34,w:-117,e:-116},layers:['topo']}),/smaller/);
  assert.throws(()=>devices.sendArea('me','phone-0001',{bounds:{s:32.9,n:33,w:-116.6,e:-116.5},layers:['mapbox']}),/layer/);
  assert.throws(()=>devices.sendArea('friend','phone-0001',{bounds:{s:32.9,n:33,w:-116.6,e:-116.5},layers:['topo']}),/not signed in/);
});

test('a late or unversioned completion leaves a resend pending, even within the same millisecond',t=>{
  t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-18T12:00:00Z')});
  const devices=new Devices(setup()),phone={id:'phone-0001'};
  devices.hello('me',phone);devices.send('me',phone.id,'r1');
  const [first]=devices.hello('me',phone).pending;
  devices.send('me',phone.id,'r1');const [second]=devices.hello('me',phone).pending;
  assert.ok(second.sent>first.sent);
  for(const sent of [first.sent,undefined]){devices.done('me',phone.id,'r1',sent);assert.deepEqual(devices.hello('me',phone).pending,[second]);}
  devices.done('me',phone.id,'r1',second.sent);assert.deepEqual(devices.hello('me',phone).pending,[]);
});

test('a device can be renamed and keeps its name; a new stable id takes over the old entry',()=>{
  const devices=new Devices(setup());devices.hello('me',{id:'phone-0001',name:'iPhone'});
  devices.rename('me','phone-0001',"Trail phone");devices.hello('me',{id:'phone-0001',name:'iPhone'});
  assert.equal(devices.list('me')[0].name,"Trail phone");
  devices.send('me','phone-0001','r1');
  devices.hello('me',{id:'stable-0002',name:'iPhone',replaces:'phone-0001'});
  const list=devices.list('me');assert.deepEqual(list.map(d=>[d.id,d.name]),[['stable-0002',"Trail phone"]]);
  assert.deepEqual(devices.hello('me',{id:'stable-0002'}).pending.map(p=>p.route),['r1']);
  devices.rename('me','stable-0002','');assert.equal(devices.list('me')[0].name,'iPhone');
  assert.throws(()=>devices.rename('friend','stable-0002','x'),/not signed in/);
});
