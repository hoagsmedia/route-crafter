import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openPlanner} from './support/planner.mjs';
import {Proposals} from '../lib/grants.mjs';

// A busy evening: more people than the old per-person cache slots, each asking again. The second round is all hits.
const people=Array.from({length:70},(_,i)=>`p${i}@example.test`);
const dir=mkdtempSync(join(tmpdir(),'rc-capacity-b-caches-'));
let request;
before(async()=>{
  Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'tailscale',SOCKET_PATH:join(dir,'http.sock'),PROXY_PORT:'',LIDAR_URLS:'',TRAILS_URL:'',
    OWNER_LOGIN:people[0],TAILSCALE_ALLOWED_LOGINS:people.join(',')});
  request=await openPlanner();
});
after(()=>rmSync(dir,{recursive:true,force:true}));
const get=(path,login)=>request('/api/'+path,null,{'tailscale-user-login':login}).then(r=>{assert.equal(r.status,200,r.bytes.toString());return r;});

test('library lists, sync indexes and suggestion counts stay cached for 70 people',async t=>{
  for(const p of people)assert.equal((await request('/api/routes/r1',{name:'Loop '+p,points:[{lat:37,lng:-119},{lat:37.001,lng:-119}]},{'tailscale-user-login':p},'PUT')).status,200);
  const sql=[],prepare=DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype,'prepare',function(text){sql.push(text);return prepare.call(this,text);});
  const scans=t.mock.method(Proposals.prototype,'all');
  const round=async()=>{for(const p of people){await get('routes',p);await get('routes?index=1',p);await get('route-activity',p);}};
  const lists=()=>sql.filter(s=>s.startsWith('SELECT body FROM documents WHERE owner=? AND kind=? AND json_valid(body)')).length,indexes=()=>sql.filter(s=>s.includes('json_array_length')).length;
  await round();
  assert.equal(lists(),70);assert.equal(indexes(),70);assert.equal(scans.mock.callCount(),70);
  await round();
  assert.equal(lists(),70,'no list rebuilt');assert.equal(indexes(),70,'no index rebuilt');assert.equal(scans.mock.callCount(),70,'no suggestion count rebuilt');
});
