import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {PNG} from 'pngjs';
import {DatabaseSync} from 'node:sqlite';
import {Terrain,enlarge} from '../lib/terrain.mjs';

const terrarium=elev=>{const png=new PNG({width:256,height:256});for(let y=0;y<256;y++)for(let x=0;x<256;x++){const v=elev(x,y)+32768,i=(y*256+x)*4;png.data[i]=Math.floor(v/256);png.data[i+1]=Math.floor(v)%256;png.data[i+2]=Math.floor((v-Math.floor(v))*256);png.data[i+3]=255;}return PNG.sync.write(png);};
const read=(bytes,x,y)=>{const p=PNG.sync.read(bytes),i=(y*256+x)*4;return p.data[i]*256+p.data[i+1]+p.data[i+2]/256-32768;};

// A stand-in for one tiler pod: answers tiles at a fixed elevation and records what it was asked.
async function pod(elevation,{fail=false}={}){const seen=[],prefetched=[];
  const server=http.createServer((req,res)=>{let body='';req.on('data',c=>body+=c);req.on('end',()=>{
    if(req.method==='POST'){prefetched.push(...JSON.parse(body).tiles);res.writeHead(202);return res.end('{}');}
    seen.push(req.url);if(fail){res.writeHead(502);return res.end();}res.writeHead(200,{'Content-Type':'image/png','X-Lidar':'full'});res.end(terrarium(typeof elevation==='function'?elevation:()=>elevation));});});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));return {url:`http://127.0.0.1:${server.address().port}`,seen,prefetched,close:()=>new Promise(r=>{server.closeAllConnections();server.close(r);})};}

test('one area always goes to the same lidar pod; a failed pod hands its tiles to the next one',async()=>{
  const pods=[await pod(100),await pod(200),await pod(300)],terrain=new Terrain(new DatabaseSync(':memory:'),{lidar:pods.map(p=>p.url)});
  try{
    // All four zoom-14 children of one zoom-13 tile land on one pod.
    const owners=new Set();for(const [x,y] of [[2866,6600],[2867,6600],[2866,6601],[2867,6601]]){const r=await terrain.tileInfo(14,x,y);assert.equal(r.source,'full');owners.add(read(r.bytes,10,10));}
    assert.equal(owners.size,1);
    const first=terrain.shard(14,2866,6600)%3;pods[first].close();await new Promise(r=>setTimeout(r,20));
    const r=await terrain.tileInfo(14,2866,6600);assert.equal(r.source,'full');assert.equal(read(r.bytes,10,10),[100,200,300][(first+1)%3]);
  }finally{terrain.agent.destroy();await Promise.all(pods.map(p=>p.close().catch(()=>{})));}
});

test('without the cluster, high zooms are enlarged from the global model and low zooms never ask the cluster',async()=>{
  const broken=await pod(0,{fail:true}),terrain=new Terrain(new DatabaseSync(':memory:'),{lidar:[broken.url]}),real=globalThis.fetch,asked=[];
  globalThis.fetch=async url=>{asked.push(String(url));return {ok:true,arrayBuffer:async()=>terrarium((x,y)=>1000+x)};};
  try{
    const r=await terrain.tileInfo(17,22941,52814);assert.equal(r.source,'model');
    assert.match(asked[0],/terrarium\/15\/5735\/13203\.png$/);// the zoom-15 parent
    // 22941 = 4·5735+1, 52814 = 4·13203+2: the second quarter across, third down, 4x enlarged.
    assert.ok(Math.abs(read(r.bytes,0,0)-(1000+64-.375))<.05);
    terrain.down.fill(0);const seen=broken.seen.length;await terrain.tileInfo(9,87,206);assert.equal(broken.seen.length,seen);// below LIDAR_MIN (10)
    await assert.rejects(terrain.tileInfo(18,0,0),/Invalid terrain tile/);
  }finally{globalThis.fetch=real;terrain.agent.destroy();await broken.close();}
});

test('enlarging keeps elevations, not colour bytes: a flat tile stays flat and a slope stays straight',()=>{
  const flat=PNG.sync.read(terrarium(()=>1234.5)),out=enlarge(flat,2,3,1);for(const [x,y] of [[0,0],[128,77],[255,255]])assert.ok(Math.abs(read(out,x,y)-1234.5)<.01);
  const slope=PNG.sync.read(terrarium(x=>255+x)),wide=enlarge(slope,1,0,0);// crosses the 255→256 red/green byte boundary
  for(const x of [10,100,200])assert.ok(Math.abs(read(wide,x,5)-(255+(x+.5)/2-.5))<.01);
});

test('saving a route warms the lidar pods along it; profiles report lidar when it was used',async()=>{
  const pods=[await pod(500),await pod(500)],terrain=new Terrain(new DatabaseSync(':memory:'),{lidar:pods.map(p=>p.url)});
  try{
    const points=[{lat:32.95,lng:-116.99},{lat:32.96,lng:-116.98}];terrain.prefetch(points);await new Promise(r=>setTimeout(r,200));
    const tiles=[...pods[0].prefetched,...pods[1].prefetched];assert.ok(tiles.length>10);assert.deepEqual([...new Set(tiles.map(t=>t[0]))].sort(),[13,14,15,16]);
    for(const [i,p] of pods.entries())for(const t of p.prefetched)assert.equal(terrain.shard(...t)%2,i);
    const profile=await terrain.profile(points);assert.equal(profile.lidar,true);assert.match(profile.resolution,/1 m lidar/);assert.equal(Math.round(profile.min),500);
  }finally{terrain.agent.destroy();await Promise.all(pods.map(p=>p.close()));}
});

test('a pod that dies mid-response fails over instead of hanging; one bad tile does not mark a pod down',async()=>{
  const dying=http.createServer((req,res)=>{res.writeHead(200,{'Content-Type':'image/png','Content-Length':'50000'});res.write(Buffer.alloc(100));setTimeout(()=>res.socket.destroy(),20);});
  await new Promise(r=>dying.listen(0,'127.0.0.1',r));
  const good=await pod(700),bad=await pod(0,{fail:true});
  const urls=[`http://127.0.0.1:${dying.address().port}`,good.url],terrain=new Terrain(new DatabaseSync(':memory:'),{lidar:urls});
  try{
    // Find a tile owned by the dying pod.
    let x=2866;while(terrain.shard(14,x,6600)%2!==0)x+=2;
    const r=await Promise.race([terrain.tileInfo(14,x,6600),new Promise((_,j)=>setTimeout(()=>j(Error('hung')),3000))]);
    assert.equal(read(r.bytes,1,1),700);assert.ok(terrain.down[0]>Date.now());
    const t2=new Terrain(new DatabaseSync(':memory:'),{lidar:[bad.url]}),real=globalThis.fetch;globalThis.fetch=async()=>({ok:true,arrayBuffer:async()=>terrarium(()=>1)});
    try{await t2.tileInfo(14,2866,6600);assert.equal(t2.down[0],0);}finally{globalThis.fetch=real;t2.agent.destroy();}
  }finally{terrain.agent.destroy();dying.closeAllConnections();dying.close();await good.close();await bad.close();}
});

test('gaps and spikes in a lidar tile (absurd heights over water) take the height around them, so 3D shows no spikes',async()=>{
  const gappy=await pod((x,y)=>x<10&&y<10?-22000:x===200?9500:x===120&&y===120?3096:5),terrain=new Terrain(new DatabaseSync(':memory:'),{lidar:[gappy.url]}),real=globalThis.fetch;
  globalThis.fetch=async()=>({ok:true,arrayBuffer:async()=>terrarium(()=>1.5)});
  try{for(const z of [14,17]){const {bytes}=await terrain.tileInfo(z,z===14?2866:22941,z===14?6600:52814);
      assert.equal(read(bytes,3,3),5);assert.equal(read(bytes,200,40),5);assert.equal(read(bytes,50,50),5);assert.equal(read(bytes,120,120),5);}}
  finally{globalThis.fetch=real;await gappy.close();}
});
