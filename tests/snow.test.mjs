import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {PNG} from 'pngjs';
import {SnowTiles,lookURL,lookSearch,choosePasses} from '../lib/snow.mjs';
import {within,indexFor,weigh,summary,snowTiles,snowOn,SNOW_ON} from '../public/snow.js';
import {snowSeen,yearSnow,combineYears,shrink,cutBlock} from '../lib/snow-worker.mjs';

const now=()=>Date.parse('2026-12-23T12:00:00Z'),KEY='season-2025-12-16';
// One pixel as the service sends it: snow index, plant index, scene class and brightness (0–1).
const px=(ndsi,ndvi=0,scene=11,light=.3)=>[Math.round((ndsi+1)*127.5),Math.round((ndvi+1)*127.5),scene*16+Math.min(15,Math.round(light/.02)),255];
const images=new Map(),image=p=>{const k=p.join();if(!images.has(k))images.set(k,PNG.sync.write({width:1040,height:1040,data:Buffer.alloc(1040*1040*4,Buffer.from(p))}));return images.get(k);};

// Scenes as the archive lists them: one that covers everything, by day, orbit and cloud.
const all={type:'Polygon',coordinates:[[[-180,-80],[180,-80],[180,80],[-180,80],[-180,-80]]]};
const scene=(day,orbit=13,cloud=0,geometry=all)=>({geometry,properties:{datetime:day+'T19:00:00Z','eo:cloud_cover':cloud,'sat:relative_orbit':orbit}});
// The service, with one clear pass in the middle of each year's window; `answer(url)` gives the pictures.
const service=(answer,seen={})=>async(url,o)=>{const body=o.body&&JSON.parse(o.body);
  if(url.endsWith('/search')){seen.lists=(seen.lists||0)+1;return Response.json({features:[scene(body.datetime.slice(0,4)+'-12-16')]});}
  if(url.endsWith('/register')){seen.searches=(seen.searches||0)+1;return Response.json({searchid:'id-'+body.filter.args[2].args[1].interval[0].slice(0,4)});}
  return answer(url,o);};

test('what one look says: snow, bare ground, or cannot tell',()=>{
  assert.equal(snowSeen(.8,0,11,.5),1);assert.equal(snowSeen(-.3,.1,5,.3),0);
  for(const cloud of [0,1,3,8,9,10])assert.equal(snowSeen(.8,0,cloud,.5),-1);// cloud never counts, either way
  assert.equal(snowSeen(.6,0,2,.05),-1);assert.equal(snowSeen(.9,-.2,6,.02),0);// deep shade: unknown; a lake: no snow
  assert.ok(snowSeen(.2,.6,4,.3)>snowSeen(.2,0,5,.3)+.2);// the same weak signal means more under trees
});

test('the usual snow is the middle of the clear years, and unseen ground says so',()=>{
  const cloud=px(.8,0,9),snow=px(.8),bare=px(-.4,.1,5),year=(...p)=>yearSnow([{at:15,data:Buffer.from(p.flat())}],31,p.length);
  const out=combineYears([year(snow,snow,cloud,cloud),year(bare,snow,snow,cloud),year(bare,bare,cloud,cloud)],4);
  assert.deepEqual([...out.subarray(0,2)],[0,255]);// one snowy year in three is not usual
  assert.deepEqual([...out.subarray(3,5)],[255,255]);assert.deepEqual([...out.subarray(6,8)],[255,85]);
  assert.deepEqual([...out.subarray(9,12)],[0,0,0]);// never clear: count 0
  assert.equal(combineYears([year(cloud),yearSnow([],31,1)],1),null);
});

test('a year is averaged over its days, so ground seen by more passes than its neighbour comes out alike',()=>{
  const cloud=px(.8,0,9),snow=px(.8),bare=px(-.4,.1,5),look=(at,...p)=>({at,data:Buffer.from(p.flat())});
  // Bare on day 5, snow from day 15 on. The second pixel misses two passes, the third is bare but for one snowy day.
  const {cover}=yearSnow([look(5,bare,bare,bare),look(15,snow,snow,snow),look(20,snow,cloud,bare),look(25,snow,cloud,bare)],30,3);
  assert.ok(Math.abs(cover[0]-2/3)<.001);assert.equal(cover[0],cover[1]);assert.ok(cover[2]<.3);
  assert.ok(combineYears([{cover:Float32Array.of(.1),index:Float32Array.of(0)}],1)[0]===0);// a dusting on a few days is not usual
});

test('passes are chosen for a whole region: spread over the window, each orbit its least cloudy',()=>{
  const range=['2023-10-17','2023-11-16'],picked=(...scenes)=>choosePasses(scenes,range).map(p=>p.day.slice(5)+'/'+p.orbit);
  // The scenes of one pass never part, whichever is clearer, and the pass is judged by all of them.
  assert.deepEqual(picked(scene('2023-10-18',13,0),scene('2023-10-18',13,80),scene('2023-10-19',13,30)),['10-19/13']);
  assert.deepEqual(picked(scene('2023-10-19'),scene('2023-10-20',56,20),scene('2023-10-29',13,40),scene('2023-11-13',13,86)),['10-19/13','10-20/56','10-29/13']);// one a part and orbit; hopelessly cloudy is left out
  assert.deepEqual(picked(),[]);
});

test('neighbouring blocks look at the same passes, and a region is listed once a year',async()=>{
  const box=(w,e)=>({type:'Polygon',coordinates:[[[w,30],[e,30],[e,50],[w,50],[w,30]]]}),asked=[];
  const s=new SnowTiles(new DatabaseSync(':memory:'),{now,minFree:0,fetcher:async(url,o)=>{asked.push(JSON.parse(o.body).bbox);
    // West of -119.53 one scene is clearer on the 11th, east of it another on the 12th: block by block they would differ.
    return Response.json({features:[scene('2023-12-11',70,5,box(-123,-119.53)),scene('2023-12-11',70,30,box(-119.6,-117)),scene('2023-12-12',70,30,box(-123,-119.53)),scene('2023-12-12',70,10,box(-119.6,-117)),scene('2023-12-11',113,0,box(-125,-120))]});}});
  const at=async(z,x,y)=>(await s.passes(['2023-12-01','2023-12-31'],z,x,y)).map(p=>p.day.slice(8)+'/'+p.orbit);
  const [west,east]=await Promise.all([at(9,85,197),at(9,86,197)]);
  assert.deepEqual(east,['11/70']);assert.deepEqual(west,['11/70','11/113']);// the same pass on both sides, plus one that saw only the west
  assert.deepEqual(await at(11,344,791),east);assert.equal(asked.length,1);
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
  const db=new DatabaseSync(':memory:');let tiles=0,mode='ok';const seen={};
  const fetcher=service(async url=>{tiles++;if(mode==='down'&&url.includes('id-2024'))return new Response('',{status:500});
    if(mode==='none')return new Response('{"message":"No assets found for tile"}',{status:404});
    return new Response(image(px(url.includes('id-2023')?-.4:.8)));},seen);
  const s=new SnowTiles(db,{fetcher,now,minFree:0,patience:300});
  const a=PNG.sync.read(await s.tile(KEY,13,1325,2888));assert.deepEqual([...a.data.subarray(0,3)],[255,255,230]);
  assert.equal(a.width,260);
  assert.equal(seen.searches,3);assert.equal(tiles,3);
  // Its whole block came with it: the neighbours and the coarser tile need no request.
  for(const t of [[13,1325,2888],[13,1327,2891],[12,662,1444]])assert.ok(await s.tile(KEY,...t));assert.equal(tiles,3);
  await Promise.all([s.tile(KEY,9,82,180),s.tile(KEY,11,331,722),s.tile(KEY,10,165,361)]);assert.equal(tiles,6);// one coarse block, once
  mode='down';await assert.rejects(s.tile(KEY,13,1332,2888),{status:502});
  mode='ok';const had=tiles;assert.ok(await s.tile(KEY,13,1332,2888));assert.equal(tiles,had+1);// only the look that failed is fetched again
 
  mode='none';assert.equal(await s.tile(KEY,13,1340,2888),null);const before=tiles;assert.equal(await s.tile(KEY,13,1340,2888),null);assert.equal(tiles,before);
  await s.worker.terminate();
});

test('a slow answer is asked for twice, and a saved hike is made ready once',async()=>{
  let tiles=0;const fetcher=service(async(url,o)=>{
    if(++tiles===1)return new Promise((_,no)=>o.signal.addEventListener('abort',()=>no(Error('aborted'))));return new Response(image(px(.8)));});
  const s=new SnowTiles(new DatabaseSync(':memory:'),{fetcher,now,minFree:0,patience:20}),hike=[{lat:46.79,lng:-121.735},{lat:46.8,lng:-121.73}];
  assert.equal(await s.prefetch(hike,'2026-12-18T16:00:00Z'),2);assert.equal(tiles,7);// two blocks of three years, one asked twice
  assert.equal(await s.prefetch(hike,'2026-12-18T16:00:00Z'),0);assert.equal(tiles,7);
  assert.ok(await s.tile('season-2025-12-16',13,1325,2888));assert.equal(tiles,7);
  assert.equal(await s.prefetch(hike,null),0);await s.worker.terminate();
});

test('a server short of disk still fetches a block once',async()=>{
  let tiles=0;const fetcher=service(async()=>{tiles++;return new Response(image(px(.8)));});
  const s=new SnowTiles(new DatabaseSync(':memory:'),{fetcher,now});s.store.free=()=>1e9;s.store.dir='.';
  for(const t of [[13,1325,2888],[13,1327,2891],[12,662,1444]])assert.ok(await s.tile(KEY,...t));
  assert.equal(tiles,3);await s.store.waitForDrain();assert.ok(await s.tile(KEY,13,1326,2889));assert.equal(tiles,3);assert.equal(s.recent.size,1);await s.worker.terminate();
});

test('only real Hike Season windows and zooms are served',async()=>{
  const s=new SnowTiles(new DatabaseSync(':memory:'),{fetcher:()=>assert.fail('no request'),now,minFree:0});
  for(const [k,z] of [['season-2026-12-16',13],['recent-2026-12-14',13],['season-2025-12-17',13],[KEY,14],[KEY,8]])await assert.rejects(s.tile(k,z,1,1),{status:400});
  const u=new URL(lookURL('pc1.x',13,1325,2888));assert.deepEqual(u.searchParams.getAll('assets'),['B03','B04','B08','B11','SCL']);assert.equal(u.searchParams.get('buffer'),'8');assert.match(u.pathname,/@4x$/);
  const {args}=lookSearch({day:'2025-12-16',orbit:13}).filter;assert.equal(args[1].args[1],13);assert.deepEqual(args[2].args[1].interval,['2025-12-16T00:00:00Z','2025-12-16T23:59:59Z']);
});

test('map tiles find their snow map and heights, and unseen ground stays apart from bare ground',()=>{
  assert.deepEqual(within(16,10607,23107,13),{z:13,x:1325,y:2888,ox:7/8,oy:3/8,size:1/8});
  assert.deepEqual([9,10,13,14,17].map(z=>indexFor(z,0,0).z),[9,9,12,13,13]);
  const d=new Uint8ClampedArray(260*260*4);for(let i=0;i<d.length;i+=4){const x=i/4%260,y=i/4/260|0;d[i]=x<130?255:0;d[i+1]=y<130?170:0;d[i+2]=9;}
  const cells=summary(weigh(d));assert.equal(d[1],255);assert.equal(d[(200*260+3)*4],0);
  assert.equal(cells[0],1);assert.equal(cells[15],0);assert.equal(cells[240],2);assert.equal(cells[255],2);
  assert.equal(snowTiles('season-2025-12-16',true),'rcsnow://season-2025-12-16/1/{z}/{x}/{y}');
  assert.equal(snowOn('photo',true),'photo');assert.equal(snowTiles('season-2025-12-16',false,snowOn('map',true)),'rcsnow://season-2025-12-16/4/{z}/{x}/{y}');// drawn maps: their own look, light and dark
  assert.ok(SNOW_ON.length*2<=10);// one digit
});
