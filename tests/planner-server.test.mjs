import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {brotliDecompressSync,gunzipSync} from 'node:zlib';
import {openPlanner} from './support/planner.mjs';
import {Proposals,Grants} from '../lib/grants.mjs';
import {People} from '../lib/people.mjs';
import {Terrain} from '../lib/terrain.mjs';
import {routeOnGraph} from '../public/routing.js';
import {withTracks} from '../lib/tracks.mjs';

test('a cached walking graph shares only its fixed edges and empty track overlays reuse the area',()=>{
  const net=JSON.parse(readFileSync(new URL('./fixtures/network.json',import.meta.url)));
  const a={lat:37.0003,lng:-119},b={lat:37,lng:-118.999},c={lat:37.001,lng:-118.9995};
  const way=net.elements.find(e=>e.type==='way'),ids=way.nodes;let reads=0;
  Object.defineProperty(way,'nodes',{get(){reads++;return ids;}});
  const before=routeOnGraph(net,a,b,{reuse:true});assert.ok(reads>0);
  reads=0;const next=routeOnGraph(net,c,a,{reuse:true});assert.equal(reads,0,'the second pair reuses the area graph');
  assert.deepEqual(next,routeOnGraph(net,c,a));
  assert.deepEqual(routeOnGraph(net,a,b,{reuse:true}),before);
  assert.equal(withTracks(net,[],{}).network,net);
});

test('terrain rendering memo compares input bytes even when coordinates stay the same',async()=>{
  const terrain=new Terrain(new DatabaseSync(':memory:'));let version=1,renders=0;
  terrain.model=async()=>Buffer.from([version]);terrain.renderTile=async({bytes})=>{renders++;return bytes;};
  await terrain.tile(12,1,2);await terrain.tile(12,1,2);assert.equal(renders,1);
  version=2;assert.deepEqual(await terrain.tile(12,1,2),Buffer.from([2]));assert.equal(renders,2);
});

test('real handler reuses network gzip, negotiates shell encoding and invalidates private activity counts',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rc-perf-test-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const owner='developer@localhost',author='friend',id='hike';
  Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'development',HOST:'127.0.0.1',PROXY_PORT:'',SOCKET_PATH:'',OWNER_LOGIN:owner,LIDAR_URLS:'',TRAILS_URL:'',OSM_FIXTURE:new URL('./fixtures/network.json',import.meta.url).pathname});
  const request=await openPlanner(),db=new DatabaseSync(join(dir,'routes.sqlite'));t.after(()=>db.close());
  const plain=await request('/app.js'),br=await request('/app.js',null,{'accept-encoding':'gzip, br'});
  assert.equal(br.headers['Content-Encoding'],'br');assert.deepEqual(brotliDecompressSync(br.bytes),plain.bytes);
  assert.equal((await request('/app.js',null,{'accept-encoding':'br;q=0, gzip'})).headers['Content-Encoding'],'gzip');
  assert.equal((await request('/app.js',null,{'if-none-match':br.headers.ETag})).status,304);
  const points=[{lat:37,lng:-119},{lat:37.001,lng:-119}];
  const net={plain:true,nodeTags:true,elements:JSON.parse(readFileSync(process.env.OSM_FIXTURE)).elements,structures:[],padding:'x'.repeat(1500)};
  // Map areas are cached in map-cache.sqlite, not the library.
  const cache=new DatabaseSync(join(dir,'map-cache.sqlite'));t.after(()=>cache.close());
  cache.prepare('INSERT INTO networks VALUES (?,?,?)').run('36.98,-119.02,37.02,-118.98',JSON.stringify(net),Date.now());
  const stringify=t.mock.method(JSON,'stringify'),gz=()=>request('/api/network',{points},{'accept-encoding':'gzip'});
  const r=await gz();assert.ok(JSON.parse(gunzipSync(r.bytes)).nodeTags);
  assert.deepEqual((await gz()).bytes,r.bytes);assert.equal(stringify.mock.calls.filter(c=>c.arguments[0]?.padding).length,1);stringify.mock.restore();
  assert.match(db.prepare("EXPLAIN QUERY PLAN SELECT id,updated FROM documents WHERE owner=? AND kind=?").get(owner,'routes').detail,/COVERING INDEX/);
  const routing={anchors:points,legs:[{mode:'snap',points}]},doc={id,routing,checkpoints:[]},people=new People(db);
  people.seen(author,'Trail Friend');people.seen(author,'Trail Friend');assert.equal(db.prepare('SELECT changes() AS n').get().n,0);
  db.prepare("INSERT INTO documents VALUES (?,?,'routes',?,?)").run(owner,id,JSON.stringify(doc),'v1');
  const grant=new Grants(db).create({grantee:author,level:'suggest',scope:{kind:'routes',id}},owner,new Set([author]));
  new Proposals(db).put(owner,id,author,doc,{...doc,checkpoints:[{id:'camp',...points[0],name:'Camp'}]},'v1');
  const scan=t.mock.method(Proposals.prototype,'all'),activity=async()=>{const r=await request('/api/route-activity');assert.equal(r.headers['Cache-Control'],'no-store');return JSON.parse(r.bytes);};
  assert.equal((await activity())[0].count,1);await activity();assert.equal(scan.mock.callCount(),1);
  new Grants(db).revoke(grant.id,owner);assert.deepEqual(await activity(),[]);assert.equal(scan.mock.callCount(),2);
});
