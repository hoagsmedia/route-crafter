import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Readable} from 'node:stream';
import {openPlanner} from './support/planner.mjs';
import {Shares} from '../lib/shares.mjs';
const schema='CREATE TABLE documents (owner TEXT NOT NULL,id TEXT NOT NULL,kind TEXT,body TEXT,updated TEXT,PRIMARY KEY(owner,id))';
const doc=(id,name,folder)=>JSON.stringify({id,name,folder,points:[]});

test('scoped folder sharing excludes other folders and can be revoked',()=>{const db=new DatabaseSync(':memory:');db.exec(schema);const insert=db.prepare('INSERT INTO documents VALUES (?,?,?,?,?)');insert.run('me','a','routes',doc('a','shared','Trip'),'now');insert.run('me','b','routes',doc('b','private','Other'),'now');const shares=new Shares(db),grant=shares.create({scope:{folder:'Trip'}},'me');assert.equal(shares.find(grant.token).permission,'view');assert.deepEqual(shares.documents(shares.find(grant.token)).map(x=>x.id),['a']);assert.throws(()=>shares.contribute(shares.find(grant.token),{}),/view-only/);assert.equal(shares.list('me')[0].token,undefined);assert.equal(shares.list('me')[0].hash,undefined);shares.revoke(grant.id,'me');assert.equal(shares.find(grant.token),null);db.close();});

test('contributors can add validated content only to the granted folder',()=>{const db=new DatabaseSync(':memory:');db.exec(schema);const shares=new Shares(db),grant=shares.create({scope:{folder:'Trip'},permission:'contribute'},'me'),share=shares.find(grant.token);const added=shares.contribute(share,{id:'overwrite-attempt',type:'waypoint',name:'Camp',folder:'Other',points:[{lat:37,lng:-119}]});assert.equal(added.folder,'Trip');assert.notEqual(added.id,'overwrite-attempt');assert.equal(shares.documents(share).length,1);assert.equal(db.prepare('SELECT owner FROM documents').get().owner,'me');db.prepare('UPDATE shares SET expires=0').run();assert.equal(shares.find(grant.token),null);db.close();});

test('a share never exposes another person’s library, and only its owner can list or revoke it',()=>{
  const db=new DatabaseSync(':memory:');db.exec(schema);const insert=db.prepare('INSERT INTO documents VALUES (?,?,?,?,?)');
  insert.run('me','same-id','routes',doc('same-id','mine','Trip'),'now');insert.run('friend','same-id','routes',doc('same-id','theirs','Trip'),'now');
  const shares=new Shares(db);
  const folder=shares.create({scope:{folder:'Trip'}},'me'),item=shares.create({scope:{kind:'routes',id:'same-id'}},'friend');
  assert.deepEqual(shares.documents(shares.find(folder.token)).map(d=>d.name),['mine']);
  assert.deepEqual(shares.documents(shares.find(item.token)).map(d=>d.name),['theirs']);
  assert.deepEqual(shares.list('friend').map(s=>s.id),[item.id]);
  shares.revoke(folder.id,'friend');assert.ok(shares.find(folder.token),'another person cannot revoke my link');
  assert.throws(()=>shares.create({scope:{folder:'Trip'}}),/Sign in/);
  db.close();
});

test('links created before per-person libraries stay with the original owner',()=>{
  const db=new DatabaseSync(':memory:');db.exec(schema);
  db.exec('CREATE TABLE shares (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, scope TEXT NOT NULL, permission TEXT NOT NULL, expires INTEGER NOT NULL)');
  db.prepare('INSERT INTO shares VALUES (?,?,?,?,?)').run('old','h',JSON.stringify({folder:'Trip'}),'view',Date.now()+1e6);
  const shares=new Shares(db,'owner@example.com');
  assert.deepEqual(shares.list('owner@example.com').map(s=>s.id),['old']);assert.deepEqual(shares.list('friend@example.com'),[]);
  db.close();
});

test('grants to or from people who are no longer invited are removed',async()=>{
  const {Grants}=await import('../lib/grants.mjs');
  const db=new DatabaseSync(':memory:');db.exec(schema);db.prepare('INSERT INTO documents VALUES (?,?,?,?,?)').run('a@x','r','routes',doc('r','R','F'),'now');
  const g=new Grants(db);g.create({grantee:'b@x',scope:{folder:'F'}},'a@x',new Set(['a@x','b@x']));
  g.prune(new Set(['a@x','b@x']));assert.equal(g.given('a@x').length,1);
  g.prune(new Set(['a@x']));assert.equal(g.given('a@x').length,0,'b was removed from the homelab');
  db.close();
});

test('deleting an item ends its links, so the same id saved again does not reopen to them',()=>{
  const db=new DatabaseSync(':memory:');db.exec(schema);const insert=db.prepare('INSERT INTO documents VALUES (?,?,?,?,?)');
  insert.run('me','hike','activities',doc('hike','Walk','Trip'),'now');
  const shares=new Shares(db),item=shares.create({scope:{kind:'activities',id:'hike'}},'me'),folder=shares.create({scope:{folder:'Trip'}},'me'),other=shares.create({scope:{kind:'routes',id:'hike'}},'me');
  db.prepare('DELETE FROM documents WHERE owner=? AND id=?').run('me','hike');shares.forgetItem('me','activities','hike');
  insert.run('me','hike','activities',doc('hike','Walk','Trip'),'later');
  assert.equal(shares.find(item.token),null);
  assert.ok(shares.find(folder.token),'folder links stay');assert.ok(shares.find(other.token),'only the deleted kind');
  db.close();
});

test('startup revokes former members’ links and the public endpoint also checks membership',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rc-revoked-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'tailscale',SOCKET_PATH:join(dir,'socket'),PROXY_PORT:'',
    OWNER_LOGIN:'owner@example.com',TAILSCALE_ALLOWED_LOGINS:'owner@example.com'});
  const db=new DatabaseSync(join(dir,'routes.sqlite'));t.after(()=>db.close());
  const shares=new Shares(db),create=owner=>shares.create({scope:{folder:'Trip'},permission:'contribute'},owner);
  const old=create('former'),current=create('owner@example.com'),request=await openPlanner();
  assert.equal(shares.find(old.token),null);
  for(const grant of [old,create('former')]){
    const headers={authorization:'Bearer '+grant.token};
    assert.equal((await request('/api/shared',null,headers)).status,401);
    assert.equal((await request('/api/shared',{name:'X'},headers)).status,401);
  }
  const headers={authorization:'Bearer '+current.token};
  assert.equal((await request('/api/shared',null,headers)).status,200);
  const slow=Readable.from((async function*(){
    shares.revoke(current.id,'owner@example.com');
    yield Buffer.from(JSON.stringify({name:'Late pin',type:'waypoint',points:[{lat:37,lng:-119}]}));
  })());
  assert.equal((await request('/api/shared',slow,headers)).status,401);
  assert.equal(db.prepare("SELECT count(*) AS n FROM documents WHERE kind='markups'").get().n,0);
});
