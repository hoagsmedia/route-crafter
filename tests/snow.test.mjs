import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {PNG} from 'pngjs';
import {SnowTiles,lookURL,lookSearch} from '../lib/snow.mjs';
import {within,indexFor,weigh,summary,snowTiles} from '../public/snow.js';
import {snowSeen,combineLooks,shrink,cutBlock} from '../lib/snow-worker.mjs';

const now=()=>Date.parse('2026-12-23T12:00:00Z'),KEY='season-2025-12-16';
// One pixel as the service sends it: snow index, plant index, scene class and brightness (0–1).
const px=(ndsi,ndvi=0,scene=11,light=.3)=>[Math.round((ndsi+1)*127.5),Math.round((ndvi+1)*127.5),scene*16+Math.min(15,Math.round(light/.02)),255];
const images=new Map(),image=p=>{const k=p.join();if(!images.has(k))images.set(k,PNG.sync.write({width:1040,height:1040,data:Buffer.alloc(1040*1040*4,Buffer.from(p))}));return images.get(k);};

test('what one look says: snow, bare ground, or cannot tell',()=>{
  assert.equal(snowSeen(.8,0,11,.5),1);assert.equal(snowSeen(-.3,.1,5,.3),0);
  for(const cloud of [0,1,3,8,9,10])assert.equal(snowSeen(.8,0,cloud,.5),-1);// cloud never counts, either way
  assert.equal(snowSeen(.6,0,2,.05),-1);assert.equal(snowSeen(.9,-.2,6,.02),0);// deep shade: unknown; a lake: no snow
  assert.ok(snowSeen(.2,.6,4,.3)>snowSeen(.2,0,5,.3)+.2);// the same weak signal means more under trees
});

test('the usual snow is the middle of the clear years, and unseen ground says so',()=>{
  const look=(...p)=>Buffer.from(p.flat());
  const cloud=px(.8,0,9),snow=px(.8),bare=px(-.4,.1,5);
  const out=combineLooks([look(snow,snow,cloud,cloud),look(bare,snow,snow,cloud),look(bare,bare,cloud,cloud)],4);
  assert.deepEqual([...out.subarray(0,2)],[0,255]);// one snowy year in three is not usual
  assert.deepEqual([...out.subarray(3,5)],[255,255]);assert.deepEqual([...out.subarray(6,8)],[255,85]);
  assert.deepEqual([...out.subarray(9,12)],[0,0,0]);// never clear: count 0
  assert.equal(combineLooks([look(cloud),null,null],1),null);
});

test('blocks are cut into tiles that overlap, and shrink without counting unseen ground as bare',()=>{
  const w=1040,d=Buffer.alloc(w*w*3);for(let y=0;y<w;y++)for(let x=0;x<w;x++){const k=(y*w+x)*3;d[k]=(x>>2)&255;d[k+1]=255;}
  const tiles=cutBlock(d,8,[0,1,2]);assert.equal(tiles.length,21);
  const at=(t,x,y)=>PNG.sync.read(t.bytes).data[(y*260+x)*4],[a,b]=tiles;
  assert.equal(at(a,258,9),at(b,2,9));assert.equal(at(a,2,0),(8>>2));// the last 2 px of one tile are the first of the next
  const half=Buffer.from([200,85,10, 0,0,0, 100,255,30, 0,0,0]);assert.deepEqual([...shrink(half,2,2)],[150,170,20]);
  assert.deepEqual([...shrink(Buffer.from([200,85,10,0,0,0,0,0,0,0,0,0]),2,2)],[0,0,0]);
  assert.equal(cutBlock(Buffer.alloc(w*w*3),8,[2])[0].bytes,null);
});

test('a tile asks each year once, is kept, and a failure is never stored as bare ground',async()=>{
  const db=new DatabaseSync(':memory:');let tiles=0,searches=0,mode='ok';
  const fetcher=async(url,o)=>{if(url.endsWith('/register')){searches++;return Response.json({searchid:'id-'+JSON.parse(o.body).filter.args[2].args[1].interval[0].slice(0,4)});}
    tiles++;if(mode==='down'&&url.includes('id-2024'))return new Response('',{status:500});
    if(mode==='none')return new Response('{"message":"No assets found for tile"}',{status:404});
    return new Response(image(px(url.includes('id-2023')?-.4:.8)));};
  const s=new SnowTiles(db,{fetcher,now,minFree:0});
  const a=PNG.sync.read(await s.tile(KEY,13,1325,2888));assert.deepEqual([...a.data.subarray(0,3)],[255,255,230]);
  assert.equal(a.width,260);
  assert.equal(searches,3);assert.equal(tiles,3);
  // Its whole block came with it: the neighbours and the coarser tile need no request.
  for(const t of [[13,1325,2888],[13,1327,2891],[12,662,1444]])assert.ok(await s.tile(KEY,...t));assert.equal(tiles,3);
  await Promise.all([s.tile(KEY,9,82,180),s.tile(KEY,11,331,722),s.tile(KEY,10,165,361)]);assert.equal(tiles,6);// one coarse block, once
  mode='down';await assert.rejects(s.tile(KEY,13,1332,2888),{status:502});
  mode='ok';assert.ok(await s.tile(KEY,13,1332,2888));
  mode='none';assert.equal(await s.tile(KEY,13,1340,2888),null);const before=tiles;assert.equal(await s.tile(KEY,13,1340,2888),null);assert.equal(tiles,before);
  await s.worker.terminate();
});

test('a slow answer is asked for twice, and a saved hike is made ready once',async()=>{
  let tiles=0;const fetcher=async(url,o)=>{if(url.endsWith('/register'))return Response.json({searchid:'id-x'});
    if(++tiles===1)return new Promise((_,no)=>o.signal.addEventListener('abort',()=>no(Error('aborted'))));return new Response(image(px(.8)));};
  const s=new SnowTiles(new DatabaseSync(':memory:'),{fetcher,now,minFree:0,patience:20}),hike=[{lat:46.79,lng:-121.735},{lat:46.8,lng:-121.73}];
  assert.equal(await s.prefetch(hike,'2026-12-18T16:00:00Z'),2);assert.equal(tiles,7);// two blocks of three years, one asked twice
  assert.equal(await s.prefetch(hike,'2026-12-18T16:00:00Z'),0);assert.equal(tiles,7);
  assert.ok(await s.tile('season-2025-12-16',13,1325,2888));assert.equal(tiles,7);
  assert.equal(await s.prefetch(hike,null),0);await s.worker.terminate();
});

test('a server short of disk still fetches a block once',async()=>{
  let tiles=0;const fetcher=async url=>{if(url.endsWith('/register'))return Response.json({searchid:'id-x'});tiles++;return new Response(image(px(.8)));};
  const s=new SnowTiles(new DatabaseSync(':memory:'),{fetcher,now});s.store.free=()=>1e9;s.store.dir='.';
  for(const t of [[13,1325,2888],[13,1327,2891],[12,662,1444]])assert.ok(await s.tile(KEY,...t));
  assert.equal(tiles,3);await s.store.waitForDrain();assert.ok(await s.tile(KEY,13,1326,2889));assert.equal(tiles,3);assert.equal(s.recent.size,1);await s.worker.terminate();
});

test('only real Hike Season windows and zooms are served',async()=>{
  const s=new SnowTiles(new DatabaseSync(':memory:'),{fetcher:()=>assert.fail('no request'),now,minFree:0});
  for(const [k,z] of [['season-2026-12-16',13],['recent-2026-12-14',13],['season-2025-12-17',13],[KEY,14],[KEY,8]])await assert.rejects(s.tile(k,z,1,1),{status:400});
  const u=new URL(lookURL('pc1.x',13,1325,2888));assert.deepEqual(u.searchParams.getAll('assets'),['B03','B04','B08','B11','SCL']);assert.equal(u.searchParams.get('buffer'),'8');assert.match(u.pathname,/@4x$/);
  assert.deepEqual(lookSearch(['2025-12-01','2025-12-31']).filter.args[2].args[1].interval,['2025-12-01T00:00:00Z','2025-12-31T23:59:59Z']);
});

test('map tiles find their snow map and heights, and unseen ground stays apart from bare ground',()=>{
  assert.deepEqual(within(16,10607,23107,13),{z:13,x:1325,y:2888,ox:7/8,oy:3/8,size:1/8});
  assert.deepEqual([9,10,13,14,17].map(z=>indexFor(z,0,0).z),[9,9,12,13,13]);
  const d=new Uint8ClampedArray(260*260*4);for(let i=0;i<d.length;i+=4){const x=i/4%260,y=i/4/260|0;d[i]=x<130?255:0;d[i+1]=y<130?170:0;d[i+2]=9;}
  const cells=summary(weigh(d));assert.equal(d[1],255);assert.equal(d[(200*260+3)*4],0);
  assert.equal(cells[0],1);assert.equal(cells[15],0);assert.equal(cells[240],2);assert.equal(cells[255],2);
  assert.equal(snowTiles('season-2025-12-16',true),'rcsnow://season-2025-12-16/1/{z}/{x}/{y}');
});
