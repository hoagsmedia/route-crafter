import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {externalCache} from '../lib/external.mjs';
import {Places} from '../lib/places.mjs';

// Real server in Tailscale mode (Unix socket plus the Caddy loopback listener), with a stand-in vector basemap.
const dir=mkdtempSync(join(tmpdir(),'rc-server-hardening-')),socket=join(dir,'http.sock'),port=39000+Math.floor(Math.random()*5000);
const SECRET='h'.repeat(40),OWNER='owner@example.com',FRIEND='friend@example.com';
let child,basemap,basemapPort;const held=[];
before(async()=>{
  // Holds every tile request open, recording when Route Crafter lets go of it.
  basemap=http.createServer((req,res)=>{const r={path:req.url,closed:false};held.push(r);res.on('close',()=>{r.closed=true;});});
  await new Promise(r=>basemap.listen(0,'127.0.0.1',r));basemapPort=basemap.address().port;
  child=spawn(process.execPath,['server.mjs'],{cwd:join(import.meta.dirname,'..'),env:{...process.env,AUTH_MODE:'tailscale',SOCKET_PATH:socket,DATA_DIR:dir,OWNER_LOGIN:OWNER,
    TAILSCALE_ALLOWED_LOGINS:`${OWNER},${FRIEND}`,PROXY_PORT:String(port),PROXY_HOST:'127.0.0.1',PROXY_SECRET:SECRET,PUBLIC_ORIGIN:'',BASEMAP_URL:`http://127.0.0.1:${basemapPort}`,LIDAR_URLS:''},stdio:['ignore','pipe','pipe']});
  let out='';await new Promise((resolve,reject)=>{child.stdout.on('data',d=>{out+=d;if(out.includes('Caddy listener')&&out.includes('Unix socket'))resolve();});child.on('exit',c=>reject(Error('Server exited '+c)));});
});
after(async()=>{child.kill();await once(child,'exit');basemap.closeAllConnections();basemap.close();rmSync(dir,{recursive:true,force:true});});

const parse=t=>{try{return t?JSON.parse(t):null;}catch{return t;}};
function call(path,login,{method='GET',body,raw,headers={}}={}){return new Promise((resolve,reject)=>{
  const req=http.request({socketPath:socket,path,method,headers:{...(login?{'Tailscale-User-Login':login}:{}),...(body||raw?{'Content-Type':'application/json'}:{}),...headers}},res=>{let t='';res.on('data',d=>t+=d);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:parse(t)}));});
  req.on('error',reject);if(raw)req.write(raw);else if(body)req.write(JSON.stringify(body));req.end();});}
function tcp(path,headers={},method='GET'){return new Promise((resolve,reject)=>{
  const req=http.request({host:'127.0.0.1',port,path,method,headers},res=>{let t='';res.on('data',d=>t+=d);res.on('end',()=>resolve({status:res.statusCode,body:parse(t)}));});req.on('error',reject);req.end();});}
const route=name=>({name,points:[{lat:37.74,lng:-119.57},{lat:37.75,lng:-119.58}],checkpoints:[]});
const hike={name:'Morning walk',points:[{lat:37.74,lng:-119.57,time:'2026-11-13T10:00:00Z'},{lat:37.75,lng:-119.58,time:'2026-11-13T10:30:00Z'}],checkpoints:[],startedAt:'2026-11-13T10:00:00Z',endedAt:'2026-11-13T11:00:00Z',source:'ios'};

test('deeply nested JSON is refused before parsing, and the server keeps answering',async()=>{
  const deep='{"name":"x","points":[],"notes":'+'['.repeat(5000)+']'.repeat(5000)+'}';
  const r=await call('/api/routes/deep',OWNER,{method:'PUT',raw:deep});
  assert.equal(r.status,400);assert.equal(r.body.error,'Request is nested too deeply.');
  // Brackets inside strings are text, not nesting.
  assert.equal((await call('/api/routes/brackets',OWNER,{method:'PUT',body:{...route('[[[{{{ ridge'),notes:'['.repeat(500)+'\\"'+'{'.repeat(500)}})).status,200);
  assert.equal((await call('/api/session',OWNER)).status,200);
});

test('malformed percent-encoding is a plain 400, on static files and in a suggestion author',async()=>{
  assert.equal((await call('/%E0%A4%A')).status,400);
  assert.equal((await call('/index.html')).status,200);
  assert.equal((await call('/api/routes/pct',OWNER,{method:'PUT',body:route('Percent')})).status,200);
  const bad=await call('/api/routes/pct/proposals/%E0%A4%A',OWNER,{method:'DELETE'});
  assert.equal(bad.status,400);assert.equal(bad.body.error,'Invalid person.');
});

test('times must be strings: numbers or arrays would be stored as sent and break the iPhone’s decoding',async()=>{
  assert.equal((await call('/api/activities/hike-ok',OWNER,{method:'PUT',body:hike})).status,200);
  for(const [what,doc] of [
    ['a point time',{...hike,points:[{...hike.points[0],time:5},hike.points[1]]}],
    ['an array time',{...hike,points:[{...hike.points[0],time:[2026]},hike.points[1]]}],
    ['the start',{...hike,startedAt:1763028000000}],
    ['a pause',{...hike,pauses:[{from:1763028600000,to:'2026-11-13T10:20:00Z'}]}],
  ]){const r=await call('/api/activities/hike-bad',OWNER,{method:'PUT',body:doc});assert.equal(r.status,400,what);}
  assert.equal((await call('/api/activities/hike-bad',OWNER)).status,404,'nothing was stored');
  // A malformed trim time is dropped, as before, rather than stored.
  const trimmed=await call('/api/activities/hike-trim',OWNER,{method:'PUT',body:{...hike,trimmedAt:12345}});
  assert.equal(trimmed.status,200);assert.equal(trimmed.body.trimmedAt,undefined);
});

test('query areas outside the globe, or with a coordinate missing, are refused without asking a provider',async()=>{
  for(const q of ['west=-500&south=0&east=-499&north=1','south=0&east=1&north=1','west=0&south=95&east=1&north=96']){
    const r=await call('/api/fires?'+q,OWNER);assert.equal(r.status,400,q);assert.equal(r.body.error,'Zoom in to load fire perimeters.');}
  assert.equal((await call('/api/elevation-point?lat=37.7',OWNER)).status,400,'a missing longitude is not 0');
  assert.equal((await call('/api/elevation-point?lat=37.7&lng=',OWNER)).status,400);
});

test('deleting an item takes its grants and links with it, so the same id saved again stays private',async()=>{
  assert.equal((await call('/api/routes/gone-1',OWNER,{method:'PUT',body:route('Shared ridge')})).status,200);
  assert.equal((await call('/api/grants',OWNER,{method:'POST',body:{grantee:FRIEND,scope:{kind:'routes',id:'gone-1'}}})).status,200);
  const link=await call('/api/shares',OWNER,{method:'POST',body:{scope:{kind:'routes',id:'gone-1'}}});assert.equal(link.status,200);
  const viaLink=()=>call('/api/shared',null,{headers:{Authorization:'Bearer '+link.body.token}});
  assert.equal((await viaLink()).status,200);
  assert.deepEqual((await call('/api/shared-with-me',FRIEND)).body.map(d=>d.id),['gone-1']);
  assert.equal((await call('/api/routes/gone-1',OWNER,{method:'DELETE'})).status,200);
  assert.equal((await call('/api/routes/gone-1',OWNER,{method:'PUT',body:route('A new private plan')})).status,200);
  assert.deepEqual((await call('/api/shared-with-me',FRIEND)).body,[]);
  assert.equal((await viaLink()).status,401);
  assert.deepEqual((await call('/api/grants',OWNER)).body,[]);
});

test('no path or method variant reaches a library without a verified login',async()=>{
  assert.equal((await call('/api/routes/kept',OWNER,{method:'PUT',body:route('Private ridge')})).status,200);
  const ts={'Tailscale-User-Login':OWNER};// never trusted on the TCP listener
  for(const [path,method] of [['/api/routes','GET'],['/api/routes','HEAD'],['/api/routes/','GET'],['/api/routes/kept','GET'],['/api/routes?index=1','GET'],['/api/collab/'+'0'.repeat(24),'GET']]){
    const r=await tcp(path,ts,method);assert.equal(r.status,401,`${method} ${path}`);}
  // Encoded or doubled slashes are not API paths at all: they reach only the public files, and find nothing.
  for(const path of ['/api%2Froutes','//api/routes','/api/..%2Froutes','/%61pi/routes']){const r=await tcp(path,{'X-Rc-Proxy':SECRET,'X-Tailnet-Login':OWNER});
    assert.notEqual(r.status,200,path);assert.ok(!JSON.stringify(r.body??'').includes('Private ridge'),path);}
  // HEAD on the API is not a way round GET's checks either: refused, with no body.
  const head=await call('/api/routes/kept',OWNER,{method:'HEAD'});assert.equal(head.status,405);assert.equal(head.body,null);
  assert.equal((await call('/api/routes/kept',FRIEND)).status,404);
});

test('a basemap tile the browser stops waiting for is let go upstream too',async()=>{
  await new Promise((resolve,reject)=>{const req=http.request({socketPath:socket,path:'/api/basemap/5/1/1.mvt',headers:{'Tailscale-User-Login':OWNER}},()=>reject(Error('answered')));req.on('error',()=>{});req.end();
    const poll=setInterval(()=>{if(held.some(h=>h.path==='/us/5/1/1.mvt')){clearInterval(poll);req.destroy();resolve();}},10);setTimeout(()=>{clearInterval(poll);reject(Error('never asked upstream'));},3000);});
  const start=Date.now();while(!held.find(h=>h.path==='/us/5/1/1.mvt').closed&&Date.now()-start<3000)await new Promise(r=>setTimeout(r,20));
  assert.ok(held.find(h=>h.path==='/us/5/1/1.mvt').closed,'the upstream request was aborted');
  assert.equal((await call('/api/session',OWNER)).status,200);
});

test('a provider that keeps failing is left alone for 30 s instead of being asked again by every request',async()=>{
  let t=0,asked=0,up=false;
  const external=externalCache({now:()=>t,request:async()=>{asked++;if(!up)throw Object.assign(Error('timeout'),{name:'TimeoutError'});return new Response('{"ok":1}',{status:200});}});
  const at=i=>new URL('https://api.example.com/v1?i='+i);
  for(let i=0;i<3;i++)await assert.rejects(external(at(i)),{status:503});
  assert.equal(asked,3);
  await assert.rejects(external(at(9)),{status:503});assert.equal(asked,3,'the fourth request is not sent');
  t+=31000;up=true;assert.deepEqual(await external(at(9)),{ok:1});assert.equal(asked,4);
  // Server errors count too; a success in between starts the count again.
  up=false;await assert.rejects(external(at(10)),{status:503});await assert.rejects(external(at(11)),{status:503});
  up=true;await external(at(12));up=false;
  await assert.rejects(external(at(13)),{status:503});await assert.rejects(external(at(14)),{status:503});
  up=true;assert.deepEqual(await external(at(15)),{ok:1},'two failures after a success do not back off');
});

test('place lookups share one download per cell and run a few at a time',async()=>{
  const real=globalThis.fetch,waiting=[];let asked=0;
  globalThis.fetch=async()=>{asked++;await new Promise(r=>waiting.push(r));return new Response('<osm><node id="1" lat="37.7400" lon="-119.5700"><tag k="name" v="Café"/><tag k="amenity" v="cafe"/></node></osm>');};
  try{
    const places=new Places(new DatabaseSync(':memory:')),cells=[0,1,2,3,4,5].map(i=>({lat:37.74+i*.01,lng:-119.57}));
    const jobs=[places.around(cells[0]),places.around(cells[0]),...cells.slice(1).map(c=>places.around(c))];
    await new Promise(r=>setImmediate(r));
    assert.equal(asked,4,'the same cell twice is one download, and only four go at once');
    assert.deepEqual(await jobs[6],[],'a lookup past the limit answers "no place known" at once');
    waiting.forEach(r=>r());const [a,b]=await Promise.all(jobs.slice(0,2));
    assert.equal(a,b);assert.equal(a[0].name,'Café');
  }finally{globalThis.fetch=real;}
});
