import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {startServer,stopServer} from './support/server.mjs';
import {openPlanner} from './support/planner.mjs';

test('walking-network areas move from the library file to the map cache once',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rc-capacity-b-db-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const library=new DatabaseSync(join(dir,'routes.sqlite'));
  library.exec('CREATE TABLE networks (key TEXT PRIMARY KEY, body TEXT NOT NULL, fetched INTEGER NOT NULL)');
  const add=library.prepare('INSERT INTO networks VALUES (?,?,?)');add.run('1,2,3,4','{"plain":true,"nodeTags":true,"elements":[],"structures":[]}',1000);add.run('5,6,7,8','{"elements":[]}',2000);
  library.close();
  const env={DATA_DIR:dir,AUTH_MODE:'development',LIDAR_URLS:'',TRAILS_URL:''};
  const rows=()=>{const cache=new DatabaseSync(join(dir,'map-cache.sqlite'));try{return cache.prepare('SELECT key,fetched FROM networks ORDER BY key').all().map(r=>({...r}));}finally{cache.close();}};
  const inLibrary=()=>{const db=new DatabaseSync(join(dir,'routes.sqlite'));try{return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='networks'").get();}finally{db.close();}};
  // A large area, so the copy is plainly visible in the cache's write-ahead log unless it is checkpointed.
  const big=new DatabaseSync(join(dir,'routes.sqlite'));big.prepare('INSERT INTO networks VALUES (?,?,?)').run('9,9,9,9','{"elements":[],"pad":"'+'x'.repeat(4e6)+'"}',500);big.close();
  let child=await startServer(env);
  try{const wal=join(dir,'map-cache.sqlite-wal');assert.ok(!existsSync(wal)||statSync(wal).size<1e6,'the copy is checkpointed out of the log');}
  finally{await stopServer(child);}
  assert.deepEqual(rows().filter(r=>r.key!=='9,9,9,9'),[{key:'1,2,3,4',fetched:1000},{key:'5,6,7,8',fetched:2000}]);assert.equal(rows().length,3);assert.equal(inLibrary(),false);
  child=await startServer(env);await stopServer(child);
  assert.deepEqual(rows().map(r=>r.key),['1,2,3,4','5,6,7,8','9,9,9,9']);assert.equal(inLibrary(),false);
  // A second start (above) found nothing to move and changed nothing.
});

test('the library database is opened with safe, explicit settings',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rc-capacity-b-pragmas-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  // Every connection the server opens, so the test can read the library's own settings (they are per connection).
  const opened=new Set(),exec=DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec=function(sql){opened.add(this);return exec.call(this,sql);};
  Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'development',HOST:'127.0.0.1',PROXY_PORT:'',SOCKET_PATH:'',LIDAR_URLS:'',TRAILS_URL:''});
  let request;try{request=await openPlanner();}finally{DatabaseSync.prototype.exec=exec;}
  const r=await request('/api/routes/r1',{name:'Saved',points:[{lat:37,lng:-119},{lat:37.001,lng:-119}]},{},'PUT');assert.equal(r.status,200);
  const db=[...opened].find(d=>d.prepare('PRAGMA database_list').all().some(x=>x.name==='main'&&x.file.endsWith('routes.sqlite')));
  const pragma=name=>Object.values(db.prepare('PRAGMA '+name).get())[0];
  assert.equal(pragma('synchronous'),2,'FULL');assert.equal(pragma('busy_timeout'),2000);assert.equal(pragma('journal_size_limit'),32*2**20);
  assert.equal(pragma('cache_size'),-16384,'16 MiB');assert.equal(pragma('journal_mode'),'wal');
  assert.ok(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='networks'").get(),'no map areas in the library');
});
