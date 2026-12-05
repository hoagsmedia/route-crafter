// node scripts/bench-planner.mjs — synthetic data only, no listeners or upstream requests.
import assert from 'node:assert/strict';
import {openPlanner} from '../tests/support/planner.mjs';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {PNG} from 'pngjs';
import {Networks} from '../lib/network.mjs';
import {routeOnGraph} from '../public/routing.js';
import {Grants,Proposals} from '../lib/grants.mjs';

const dir=mkdtempSync(join(tmpdir(),'rc-bench-')),root=join(import.meta.dirname,'..');
const owner='developer@localhost';
Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'development',HOST:'127.0.0.1',SOCKET_PATH:'',OWNER_LOGIN:owner,
  PROXY_PORT:'',TRAILS_URL:'',LIDAR_URLS:'',OSM_FIXTURE:join(root,'tests/fixtures/network.json')});
globalThis.fetch=async()=>{throw Error('Unexpected external request in benchmark');};
const dispatch=await openPlanner();
async function request(...args){
  const res=await dispatch(...args);assert.equal(res.status,200,args[0]+' '+res.bytes?.subarray(0,140));return res;
}
async function median(label,fn){
  for(let i=0;i<4;i++)await fn();
  const times=[];for(let i=0;i<31;i++){const start=performance.now();await fn();times.push(performance.now()-start);}
  console.log(label,times.sort((a,b)=>a-b)[15].toFixed(3),'ms');
}
try {
  const db=new DatabaseSync(join(dir,'routes.sqlite')),map=new DatabaseSync(join(dir,'map-cache.sqlite'));
  const elements=[],side=64,point=(x,y)=>({lat:37.002+y*.0002,lng:-118.998+x*.0002});
  for(let y=0;y<side;y++)for(let x=0;x<side;x++){const p=point(x,y);elements.push({type:'node',id:y*side+x,lat:p.lat,lon:p.lng});}
  for(let i=0;i<side;i++)for(const horizontal of [true,false])elements.push({type:'way',id:elements.length,nodes:Array.from({length:side},(_,j)=>horizontal?i*side+j:j*side+i),tags:{highway:'path',name:'Ridge'}});
  const area={plain:true,nodeTags:true,elements,structures:[]},start=point(0,0),end=point(57,57),points=[start,end];
  const key=[Math.floor((start.lat-.006)*50)/50,Math.floor((start.lng-.006)*50)/50,Math.ceil((end.lat+.006)*50)/50,Math.ceil((end.lng+.006)*50)/50].join(',');
  db.prepare('INSERT INTO networks VALUES (?,?,?)').run(key,JSON.stringify(area),Date.now());
  const net=new Networks(db);
  await median('SQLite area load + parse',()=>{net.memo.clear();return net.get(points);});
  await median('Memory area load',()=>net.get(points));
  await median('Cold graph build + route',()=>routeOnGraph({...area},start,end));
  await median('Repeated /api/snap',async()=>{const r=await request('/api/snap',{start,end,lenient:true});assert.ok(JSON.parse(r.bytes).points.length>50);});
  await median('Repeated /api/network (gzip)',()=>request('/api/network',{points},{'accept-encoding':'gzip'}));
  const png=new PNG({width:256,height:256});png.data.fill(128);const bytes=PNG.sync.write(png);
  const x=Math.floor((start.lng+180)/360*4096),y=Math.floor((1-Math.asinh(Math.tan(start.lat*Math.PI/180))/Math.PI)/2*4096);
  for(let i=-1;i<=1;i++)for(let j=-1;j<=1;j++)map.prepare('INSERT INTO terrain_tiles VALUES (?,?,?,?,?)').run('12/'+(x+i)+'/'+(y+j),bytes,Date.now(),bytes.length,Date.now());
  await median('Warm /api/elevation',()=>request('/api/elevation',{points}));
  await median('Repeated terrain PNG',()=>request('/api/terrain-tile/12/'+x+'/'+y+'.png'));
  const proposals=new Proposals(db),grants=new Grants(db),routing={anchors:points,legs:[{mode:'snap',points:Array.from({length:256},(_,i)=>point(i/5,i/5))}]};
  for(let i=0;i<16;i++){const id='route-'+i,author='friend',doc={id,routing,checkpoints:[]};
    db.prepare("INSERT INTO documents VALUES (?,?,'routes',?,?)").run(owner,id,JSON.stringify(doc),'v1');
    grants.create({grantee:author,level:'suggest',scope:{kind:'routes',id}},owner,new Set([author]));
    proposals.put(owner,id,author,doc,{...doc,checkpoints:[{id:'camp',...end,name:'Camp'}]},'v1');}
  await median('Repeated /api/route-activity',async()=>assert.equal(JSON.parse((await request('/api/route-activity')).bytes).length,16));
  const shell=JSON.parse(readFileSync(join(root,'public/sw.js'),'utf8').match(/const SHELL=(\[.*?\]);/)[1].replaceAll("'",'"'));
  // HTML, linked styles, static ES imports and the MapLibre worker used by the initial flat map.
  const html=(await request('/')).bytes.toString();
  const initial=new Set(['/',...html.matchAll(/(?:rel="stylesheet" href|type="module" src)="([^"]+)"/g)].map(m=>typeof m==='string'?m:m[1]));
  initial.add('/maplibre/maplibre-gl-worker.mjs');
  let initialBytes=0;
  for(const path of initial){
    initialBytes+=(await request(path,null,{'accept-encoding':'br, gzip'})).bytes.length;
    if(!/\.m?js$/.test(path))continue;
    const code=(await request(path)).bytes.toString();
    for(const match of code.matchAll(/^import (?:[^'";]*?from )?['"]([^'"]+)['"]/gm))initial.add(new URL(match[1],'http://localhost'+path).pathname);
  }
  console.log('Initial flat map:',initial.size,'assets,',initialBytes,'encoded bytes');
  let wire=0,raw=0;for(const path of shell){raw+=(await request(path)).bytes.length;wire+=(await request(path,null,{'accept-encoding':'br, gzip'})).bytes.length;}
  console.log('First-install shell:',shell.length,'assets,',raw,'raw bytes,',wire,'encoded bytes');
  db.close();map.close();
} finally {rmSync(dir,{recursive:true,force:true});}
