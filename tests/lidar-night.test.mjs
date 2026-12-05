import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {Terrain,routeBoxes} from '../lib/terrain.mjs';

test('the want-list carries bounding boxes only: no names, owners, ids, points or times',()=>{
  const whitney={id:'secret-id',name:'Private summit plan',owner:'alex@example.com',notes:'meet at 4am',startTime:'2026-11-23T12:00:00.000Z',
    points:[{lat:36.5786,lng:-118.2923,time:'2026-11-01T10:00:00Z',altitude:4421},{lat:36.5869,lng:-118.24}],checkpoints:[{lat:36.58,lng:-118.26,name:'Trail Camp'}]};
  const boxes=routeBoxes([whitney,{...whitney,id:'copy'},{points:[]},{points:[{lat:95,lng:0}]},null,{points:[{lat:10,lng:-120},{lat:20,lng:-100}]}]);
  // One box for the two identical routes; the empty, invalid and continent-sized ones are left out.
  assert.equal(boxes.length,1);const [w,s,e,n]=boxes[0];
  assert.ok(boxes[0].every(v=>typeof v==='number'&&Number.isFinite(v)&&Math.round(v*100)/100===v));
  assert.equal(JSON.stringify(boxes),JSON.stringify([[w,s,e,n]]));// nothing but four numbers per box
  for(const word of ['secret','Private','alex','4am','Trail Camp','2026'])assert.ok(!JSON.stringify(boxes).includes(word));
  // About 5 km all round, rounded outwards to 0.01 degrees.
  assert.ok(w<=-118.2923-.055&&w>=-118.2923-.07);assert.ok(e>=-118.24+.055&&e<=-118.24+.07);
  assert.ok(s<=36.5786-.045&&s>=36.5786-.06);assert.ok(n>=36.5869+.045&&n<=36.5869+.06);
});

test('every lidar pod is sent the whole want-list; the seeded regions are valid boxes',async()=>{
  const terrain=new Terrain(new DatabaseSync(':memory:'),{lidar:['http://a:1','http://b:1','http://c:1']}),sent=[];
  terrain.lidarGet=async(i,path,{method,payload})=>{sent.push([i,path,method,payload]);if(i===1)throw Error('down');return {};};
  assert.deepEqual(await terrain.want([[-118.3,36.5,-118.2,36.6]]),[1],'the pod that missed it is named, to be sent it again');
  assert.deepEqual(sent.map(s=>s.slice(0,3)),[[0,'/want','POST'],[1,'/want','POST'],[2,'/want','POST']]);
  assert.deepEqual(JSON.parse(sent[0][3]),{boxes:[[-118.3,36.5,-118.2,36.6]]});
  sent.length=0;assert.deepEqual(await terrain.want([[-118.3,36.5,-118.2,36.6]],[2]),[]);assert.deepEqual(sent.map(s=>s[0]),[2],'a retry goes only to the pods that missed it');
  const {regions}=JSON.parse(readFileSync(new URL('../lib/lidar-regions.json',import.meta.url),'utf8'));
  assert.ok(regions.length>=2);for(const {box:[w,s,e,n]} of regions)assert.ok(w<e&&s<n&&e-w<=3&&n-s<=3);
});

// The pod's own helpers are Python (cluster/lidar/night.py, no GDAL): run there when python3 is to hand.
const python=(code)=>spawnSync('python3',['-c',`import sys,json\nsys.path.insert(0,'cluster/lidar')\nimport night\nfrom datetime import datetime,timezone\n${code}`],{encoding:'utf8',cwd:new URL('..',import.meta.url)});
const has=spawnSync('python3',['--version']).status===0;

test('the pod works only at night in Los Angeles, shards as the app does, and never offers a wanted source for eviction',{skip:!has},()=>{
  const r=python(`
at=lambda s: night.in_window(datetime.fromisoformat(s).replace(tzinfo=timezone.utc))
print(json.dumps({
 # Winter (UTC-8): 01:00 is 09:00Z, 05:00 is 13:00Z. Summer (UTC-7): 01:00 is 08:00Z.
 'window':[at('2026-11-23T08:59:00'),at('2026-11-23T09:00:00'),at('2026-11-23T12:59:00'),at('2026-11-23T13:00:00'),at('2026-07-01T08:00:00'),at('2026-07-01T12:00:00'),at('2026-11-23T20:00:00')],
 'shard':[night.shard(13,1404,3210),night.shard(15,1404*4+3,3210*4+1),night.shard(13,0,0)],
 'boxes':night.clean_boxes([[-118.6,36.2,-118.0,36.9],[1,2,3],'x',[0,0,10,10],[-118,36,-119,37],[float('nan'),0,1,1],[True,0,1,1]]),
 'tiles':[len(night.wanted_tiles([[-118.6,36.2,-118.0,36.9]],p,3)) for p in range(3)],
 'whole':len(set(t for p in range(3) for t in night.wanted_tiles([[-118.6,36.2,-118.0,36.9],[-118.6,36.2,-118.0,36.9]],p,3))),
 'order':night.eviction_order([(30,'c.tif'),(10,'wanted.tif'),(20,'a.tif'),(5,'b.tif')],{'wanted.tif'}),
 'none':night.eviction_order([(10,'wanted.tif')],{'wanted.tif'}),
}))`);
  assert.equal(r.status,0,r.stderr);const v=JSON.parse(r.stdout);
  assert.deepEqual(v.window,[false,true,true,false,true,false,false]);
  // The same pod for a tile and its zoom-13 parent, and the app's own hash (lib/terrain.mjs shard).
  const mine=(z,x,y)=>{const d=Math.max(0,z-13),kx=x>>>d,ky=y>>>d;return (Math.imul(kx,73856093)^Math.imul(ky,19349663))>>>0;};
  assert.deepEqual(v.shard,[mine(13,1404,3210),mine(15,1404*4+3,3210*4+1),0]);assert.equal(v.shard[0],v.shard[1]);
  assert.deepEqual(v.boxes,[[-118.6,36.2,-118.0,36.9]]);
  // The three pods split the region between them: every tile once, none twice.
  assert.ok(v.tiles.every(n=>n>0));assert.equal(v.tiles[0]+v.tiles[1]+v.tiles[2],v.whole);
  // Least recently used first, and the wanted source is never on the list.
  assert.deepEqual(v.order,[[5,'b.tif'],[20,'a.tif'],[30,'c.tif']]);assert.deepEqual(v.none,[]);
});

test('the source cache stays under its cap and leaves the node room: least recently used go first, never a wanted one',{skip:!has},()=>{
  const r=python(`
G=2**30
print(json.dumps({
 'room':[night.has_room(80*G,40*G,1*G,50*G,100*G),night.has_room(50.5*G,40*G,1*G,50*G,100*G),night.has_room(200*G,99.5*G,1*G,50*G,100*G)],
 'trim':night.trim_order([(30,'c.tif',40),(10,'wanted.tif',50),(20,'a.tif',30),(5,'b.tif',20)],{'wanted.tif'},140,90),
 'fits':night.trim_order([(5,'b.tif',20)],set(),20,80),
 'wantedOnly':night.trim_order([(5,'wanted.tif',500)],{'wanted.tif'},500,80)}))`);
  assert.equal(r.status,0,r.stderr);
  const v=JSON.parse(r.stdout);
  assert.deepEqual(v.room,[true,false,false],'room needs both the free-space margin and the cap');
  assert.deepEqual(v.trim,['b.tif','a.tif'],'oldest first, skipping the wanted source, until within the cap (140 - 20 - 30 = 90)');
  assert.deepEqual(v.fits,[]);assert.deepEqual(v.wantedOnly,[]);
});

test('overnight, each area is cut down to zoom 17, and its zoom 10-12 tiles go to the pods they shard to',{skip:!has},()=>{
  const r=python(`
a=night.area_tiles(1404,3210)
box=[[-118.6,36.2,-118.0,36.9]]
parents=[night.wanted_parents(box,p,3) for p in range(3)]
print(json.dumps({
 'count':len(a),'first':a[0],'zooms':sorted(set(t[0] for t in a)),'unique':len(set(a)),
 'inside':all((x>>(z-13),y>>(z-13))==(1404,3210) for z,x,y in a),
 'coarse_first':[t[0] for t in a]==sorted(t[0] for t in a),
 'parent_zooms':sorted(set(t[0] for p in parents for t in p)),
 'owned':all(night.shard(*t)%3==p for p in range(3) for t in parents[p]),
 'split':len(set(t for p in parents for t in p))==sum(len(p) for p in parents),
}))`);
  assert.equal(r.status,0,r.stderr);const v=JSON.parse(r.stdout);
  assert.equal(v.count,1+4+16+64+256);assert.deepEqual(v.first,[13,1404,3210]);assert.deepEqual(v.zooms,[13,14,15,16,17]);
  assert.equal(v.unique,v.count);assert.ok(v.inside&&v.coarse_first);
  assert.deepEqual(v.parent_zooms,[10,11,12]);assert.ok(v.owned&&v.split,'each zoom 10-12 tile is cut once, by the pod that serves it');
});

test('Mapterhorn PMTiles: tile ids follow the spec, directories parse, lookups find tiles, runs and leaves',{skip:!has},()=>{
  const r=spawnSync('python3',['-c',`import sys,json
sys.path.insert(0,'cluster/lidar')
import mapterhorn as m
def enc(n):
    out=bytearray()
    while True:
        b=n&0x7f;n>>=7
        out.append(b|(0x80 if n else 0))
        if not n:return bytes(out)
# ids 5-6 (a run of 2 at offset 0), 8 (one tile, contiguous: offset 100), 9 (a leaf directory, contiguous: offset 150)
d=enc(3)+enc(5)+enc(3)+enc(1)+enc(2)+enc(1)+enc(0)+enc(100)+enc(50)+enc(40)+enc(1)+enc(0)+enc(0)
e=m.parse_directory(d)
print(json.dumps({'ids':[m.tile_id(*t) for t in [(0,0,0),(1,0,0),(1,0,1),(1,1,1),(1,1,0),(2,0,0),(3,7,0)]],
 'archive':m.archive(16,11240,25602),'dir':e,
 'find':[m.find(e,t) for t in (4,5,6,7,8,9,10)],'range':[m.fetch(12,0,0),m.fetch(17,0,0)]}))`],{encoding:'utf8',cwd:new URL('..',import.meta.url)});
  assert.equal(r.status,0,r.stderr);const v=JSON.parse(r.stdout);
  assert.deepEqual(v.ids,[0,1,2,3,4,5,84]);// zoom 3: 21 lower tiles, then position 63 on the curveassert.equal(v.archive,'6-10-25');
  assert.deepEqual(v.dir,[[5,2,100,0],[8,1,50,100],[9,0,40,150]]);
  assert.deepEqual(v.find,[null,[5,2,100,0],[5,2,100,0],null,[8,1,50,100],[9,0,40,150],[9,0,40,150]]);
  assert.deepEqual(v.range,[null,null],'zooms outside 13-16 are never asked for');
});
