import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {Readable} from 'node:stream';
import {Shares} from '../lib/shares.mjs';
import {openPlanner} from './support/planner.mjs';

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
