import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {gunzipSync} from 'node:zlib';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {loopbackHostAllowed} from '../lib/auth.mjs';
import {DatabaseSync} from 'node:sqlite';

const dir=mkdtempSync(join(tmpdir(),'rc-hardening-'));
const port=33000+Math.floor(Math.random()*10000);
let server;
before(async()=>{
  server=spawn(process.execPath,['server.mjs'],{cwd:join(import.meta.dirname,'..'),env:{...process.env,AUTH_MODE:'development',PORT:String(port),HOST:'127.0.0.1',DATA_DIR:dir,PUBLIC_ORIGIN:''},stdio:['ignore','pipe','pipe']});
  await Promise.race([once(server.stdout,'data'),once(server,'exit').then(([c])=>{throw Error('Server exited '+c);})]);
});
after(async()=>{server.kill();await once(server,'exit');rmSync(dir,{recursive:true,force:true});});

// Raw http.request so the test controls the Host header exactly.
function call(path,{method='GET',host=`127.0.0.1:${port}`,headers={},body}={}){
  return new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port,path,method,headers:{Host:host,...(body?{'Content-Type':'application/json'}:{}),...headers}},res=>{let text='';res.on('data',d=>text+=d);res.on('end',()=>resolve({status:res.statusCode,body:text?JSON.parse(text):null}));});
    req.on('error',reject);if(body)req.write(JSON.stringify(body));req.end();
  });
}
const route={name:'Conflict ridge',points:[{lat:37.74,lng:-119.57},{lat:37.75,lng:-119.58}],checkpoints:[]};

test('loopback host check accepts local names only',()=>{
  for(const host of ['localhost:3000','127.0.0.1:3000','[::1]:3000','localhost'])assert.equal(loopbackHostAllowed({headers:{host}}),true,host);
  for(const host of ['evil.example:3000','127.0.0.1.evil.example','localhost.evil.example',undefined,'bad host'])assert.equal(loopbackHostAllowed({headers:{host}}),false,String(host));
});

test('development mode refuses DNS-rebinding hosts, even without an Origin header',async()=>{
  assert.equal((await call('/api/routes')).status,200);
  assert.equal((await call('/api/routes',{host:`attacker.example:${port}`})).status,421);
  assert.equal((await call('/api/routes/x',{method:'PUT',host:`attacker.example:${port}`,headers:{Origin:`http://attacker.example:${port}`},body:route})).status,421);
  assert.equal((await call('/',{host:`attacker.example:${port}`})).status,421);
});

test('saving over an edit made on another device reports a conflict instead of overwriting',async()=>{
  const first=await call('/api/routes/conflict-1',{method:'PUT',body:route});assert.equal(first.status,200);
  const base=first.body.updatedAt;
  // Another device saves a newer version.
  await new Promise(r=>setTimeout(r,5));
  const other=await call('/api/routes/conflict-1',{method:'PUT',body:{...route,name:'Edited on phone',baseUpdatedAt:base}});assert.equal(other.status,200);
  // The stale editor is refused and receives the current copy to recover from.
  const stale=await call('/api/routes/conflict-1',{method:'PUT',body:{...route,name:'Stale browser edit',baseUpdatedAt:base}});
  assert.equal(stale.status,409);assert.equal(stale.body.conflict,true);assert.equal(stale.body.current.name,'Edited on phone');
  assert.equal((await call('/api/routes/conflict-1')).body.name,'Edited on phone');
  // An explicit overwrite (no base) and native clients that never send one still work.
  assert.equal((await call('/api/routes/conflict-1',{method:'PUT',body:{...route,name:'Overwrite'}})).status,200);
  assert.equal((await call('/api/routes/conflict-1')).body.name,'Overwrite');
  // A brand-new item with a client-chosen id is created idempotently.
  const created=await call('/api/routes/client-chosen-1',{method:'PUT',body:route});assert.equal(created.status,200);
  // A versioned save of an item that no longer exists (deleted elsewhere) is refused, not silently re-created.
  const gone=await call('/api/routes/deleted-elsewhere',{method:'PUT',body:{...route,baseUpdatedAt:base}});assert.equal(gone.status,409);assert.equal(gone.body.deleted,true);
  assert.equal((await call('/api/routes/deleted-elsewhere')).status,404);
  assert.equal((await call('/api/routes/client-chosen-1',{method:'PUT',body:{...route,baseUpdatedAt:created.body.updatedAt}})).status,200);
  assert.equal((await call('/api/routes')).body.filter(r=>r.id==='client-chosen-1').length,1);
});

test('retrying a save whose response was lost is not reported as a conflict',async()=>{
  const first=await call('/api/routes/retry-1',{method:'PUT',body:route});
  const edit={...route,name:'Edited',baseUpdatedAt:first.body.updatedAt};
  const landed=await call('/api/routes/retry-1',{method:'PUT',body:edit});assert.equal(landed.status,200);
  // The client never saw `landed`, so it retries with the same stale base.
  const retry=await call('/api/routes/retry-1',{method:'PUT',body:edit});
  assert.equal(retry.status,200);assert.equal(retry.body.updatedAt,landed.body.updatedAt);assert.equal(retry.body.name,'Edited');
  // A genuinely different stale edit is still a conflict.
  assert.equal((await call('/api/routes/retry-1',{method:'PUT',body:{...edit,name:'Different'}})).status,409);
});

test('activity routeId is limited to a valid route id',async()=>{
  const hike={...route,startedAt:'2026-11-13T10:00:00Z',endedAt:'2026-11-13T11:00:00Z',routeId:'x'.repeat(5000)};
  assert.equal((await call('/api/activities/hike-1',{method:'PUT',body:hike})).body.routeId,null);
  assert.equal((await call('/api/activities/hike-2',{method:'PUT',body:{...hike,routeId:'conflict-1'}})).body.routeId,'conflict-1');
});

// Raw response (status, headers, bytes) with full control of the request target, headers and body chunks.
function raw(path,{method='GET',headers={},chunks=[]}={}){
  return new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port,path,method,headers,agent:false},res=>{const parts=[];res.on('data',d=>parts.push(d));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,bytes:Buffer.concat(parts)}));});
    req.on('error',reject);(async()=>{for(const c of chunks){req.write(c);await new Promise(r=>setTimeout(r,15));}req.end();})();
  });
}

test('library lists are sent compressed and revalidate with 304 until something changes',async()=>{
  const long={...route,name:'Long ridge',points:Array.from({length:400},(_,i)=>({lat:37.7+i*1e-4,lng:-119.5-i*1e-4}))};
  assert.equal((await call('/api/routes/etag-1',{method:'PUT',body:long})).status,200);
  const plain=await raw('/api/routes');assert.equal(plain.status,200);assert.equal(plain.headers['content-encoding'],undefined);
  // The default list is still the full documents, geometry included (the iPhone app decodes it as such).
  const list=JSON.parse(plain.bytes);assert.equal(list.find(r=>r.id==='etag-1').points.length,400);
  const [zipped,...peers]=await Promise.all(Array.from({length:3},()=>raw('/api/routes',{headers:{'Accept-Encoding':'gzip, br'}})));for(const peer of peers)assert.deepEqual(peer.bytes,zipped.bytes);assert.equal(zipped.headers['content-encoding'],'gzip');
  assert.deepEqual(JSON.parse(gunzipSync(zipped.bytes)),list);assert.ok(zipped.bytes.length<plain.bytes.length/2,`${zipped.bytes.length} of ${plain.bytes.length}`);
  const etag=plain.headers.etag;assert.ok(etag);assert.equal(zipped.headers.etag,etag);assert.match(plain.headers['cache-control'],/private/);assert.match(plain.headers['cache-control'],/no-cache/);
  const again=await raw('/api/routes',{headers:{'If-None-Match':etag}});assert.equal(again.status,304);assert.equal(again.bytes.length,0);
  assert.equal((await raw('/api/routes/etag-1',{headers:{'If-None-Match':etag}})).status,304);
  // Any write (here a delete of another record) invalidates it; so does a no-longer-existing id.
  assert.equal((await call('/api/routes/etag-2',{method:'PUT',body:route})).status,200);
  const changed=await raw('/api/routes',{headers:{'If-None-Match':etag}});assert.equal(changed.status,200);assert.notEqual(changed.headers.etag,etag);
  assert.equal((await call('/api/routes/etag-2',{method:'DELETE'})).status,200);
  assert.equal((await raw('/api/routes',{headers:{'If-None-Match':changed.headers.etag}})).status,200);
  assert.equal((await raw('/api/routes/etag-2')).status,404);
  // Answers that are not stored documents are never cacheable.
  assert.equal((await raw('/api/session')).headers['cache-control'],'no-store');
});

test('request bodies keep multi-byte characters split across chunks, and oversized bodies are refused early',async()=>{
  const text=Buffer.from(JSON.stringify({...route,name:'Crête “ridge” 山'})),cut=text.indexOf(Buffer.from('ê'))+1;
  const saved=await raw('/api/routes/utf8-1',{method:'PUT',headers:{'Content-Type':'application/json','Content-Length':text.length},chunks:[text.subarray(0,cut),text.subarray(cut)]});
  assert.equal(saved.status,200);assert.equal(JSON.parse(saved.bytes).name,'Crête “ridge” 山');
  assert.equal((await call('/api/routes/utf8-1')).body.name,'Crête “ridge” 山');
  const big=await raw('/api/routes/too-big',{method:'PUT',headers:{'Content-Type':'application/json','Content-Length':17*1024*1024}}).catch(e=>({status:e.code}));
  assert.ok(big.status===413||big.status==='ECONNRESET',String(big.status));
  assert.equal((await call('/api/routes/too-big')).status,404);
});

test('malformed requests are answered without crashing the server or exposing internals',async()=>{
  // A request target that is not a URL used to reject the handler and end the process.
  assert.equal((await raw('//')).status,400);
  assert.equal((await call('/healthz')).status,200);
  for(const [path,body] of [['/api/network','null'],['/api/snap','7'],['/api/routes/bad-1','{"name":"x","points":[{"lat":1,"lng":1},{"lat":2,"lng":2}],"routing":{"anchors":[{"lat":1,"lng":1},{"lat":2,"lng":2}],"legs":[null]}}']]){
    const res=await raw(path,{method:path.includes('bad-1')?'PUT':'POST',headers:{'Content-Type':'application/json'},chunks:[body]});
    assert.equal(res.status,400,path);assert.doesNotMatch(res.bytes.toString(),/Cannot read|undefined|null \(|properties/,path);
  }
  assert.equal((await call('/healthz')).status,200);
});

test('shell files revalidate with 304 and are gzipped for clients that accept it',async()=>{
  const first=await raw('/app.js');assert.equal(first.status,200);assert.ok(first.headers.etag);assert.equal(first.headers['cache-control'],'no-cache');
  assert.equal((await raw('/app.js',{headers:{'If-None-Match':first.headers.etag}})).status,304);
  const [zipped,...peers]=await Promise.all(Array.from({length:3},()=>raw('/app.js',{headers:{'Accept-Encoding':'gzip'}})));for(const peer of peers)assert.deepEqual(peer.bytes,zipped.bytes);assert.equal(zipped.headers['content-encoding'],'gzip');
  assert.deepEqual(gunzipSync(zipped.bytes),first.bytes);assert.ok(zipped.bytes.length<first.bytes.length/2);
  // Images are already compressed; paths outside the shell are still refused.
  assert.equal((await raw('/vendor/images/marker-icon.png',{headers:{'Accept-Encoding':'gzip'}})).headers['content-encoding'],undefined);
  assert.equal((await raw('/missing.js')).status,404);assert.equal((await raw('/vendor')).status,404);
});

test('an edit is seen by the index and ETag even when its new version stays below another item\'s',async()=>{
  const pts=[{lat:37.7,lng:-119.5},{lat:37.71,lng:-119.51}];
  for(const id of ['rev-a','rev-b'])assert.equal((await call('/api/routes/'+id,{method:'PUT',body:{name:id,points:pts,checkpoints:[]}})).status,200);
  // rev-b carries a version from the future (a clock that stepped back, or per-item version bumps): max(updated) is fixed.
  const db=new DatabaseSync(join(dir,'routes.sqlite'));db.prepare("UPDATE documents SET updated='2099-01-01T00:00:00.000Z' WHERE id='rev-b'").run();db.close();
  const before=await raw('/api/routes?index=1');
  assert.equal((await call('/api/routes/rev-a',{method:'PUT',body:{name:'rev-a renamed',points:pts,checkpoints:[]}})).status,200);
  const after=await raw('/api/routes?index=1');
  assert.notEqual(after.headers.etag,before.headers.etag);
  assert.equal(JSON.parse(after.bytes).find(r=>r.id==='rev-a').name,'rev-a renamed');
});
