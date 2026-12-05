import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {PNG} from 'pngjs';
import {Terrain,joinTiles} from '../lib/terrain.mjs';

// A 256-px Terrarium tile whose every pixel encodes a height unique to its child and place.
function child(n){const png=new PNG({width:256,height:256});
  for(let y=0;y<256;y++)for(let x=0;x<256;x++){const v=Math.round((1000*n+x+y/256+32768)*256),i=(y*256+x)*4;png.data[i]=v>>16&255;png.data[i+1]=v>>8&255;png.data[i+2]=v&255;png.data[i+3]=255;}
  return png;}
const height=(d,w,x,y)=>{const i=(y*w+x)*4;return d[i]*256+d[i+1]+d[i+2]/256-32768;};

test('a 512-px tile is its four children side by side, every elevation bit-identical',()=>{
  const kids=[1,2,3,4].map(child),out=PNG.sync.read(joinTiles(kids));
  assert.equal(out.width,512);assert.equal(out.height,512);
  for(const [i,[ox,oy]] of [[0,0],[256,0],[0,256],[256,256]].entries())for(const [x,y] of [[0,0],[255,0],[17,201],[255,255]]){
    const at=((oy+y)*512+ox+x)*4,from=(y*256+x)*4;
    assert.deepEqual([...out.data.subarray(at,at+4)],[...kids[i].data.subarray(from,from+4)]);
    assert.equal(height(out.data,512,ox+x,oy+y),height(kids[i].data,256,x,y));}
  assert.throws(()=>joinTiles([child(1),child(2),child(3),new PNG({width:128,height:128})]));
});

test('the 512 route asks for the four children one zoom in, takes its least settled source, and is kept in memory only when real',async()=>{
  const terrain=new Terrain(new DatabaseSync(':memory:'),{lidar:['http://localhost'],ram:1e6}),asked=[];let sources=['full','full','partial','full'];
  terrain.tileInfo=async(z,x,y)=>{asked.push([z,x,y].join('/'));return {bytes:Buffer.from([asked.length]),source:sources[(x&1)+(y&1)*2]};};
  terrain.renderTile=async({join})=>Buffer.concat(join);
  const tile=await terrain.tile512(14,10,20);
  assert.deepEqual(asked,['15/20/40','15/21/40','15/20/41','15/21/41']);assert.equal(tile.source,'partial');assert.deepEqual([...tile.bytes],[1,2,3,4]);
  assert.deepEqual(await terrain.tile512(14,10,20),tile);assert.equal(asked.length,4);// from memory
  sources=['full','pending','full','full'];
  assert.equal((await terrain.tile512(14,11,20)).source,'pending');await terrain.tile512(14,11,20);assert.equal(asked.length,12);// a stand-in is never kept
  await assert.rejects(terrain.tile512(17,0,0),/Invalid terrain tile/);await assert.rejects(terrain.tile512(3,8,0),/Invalid terrain tile/);
});

test('requests for the same cold 512-px tile at once share one join',async()=>{
  const terrain=new Terrain(new DatabaseSync(':memory:'),{lidar:['http://localhost'],ram:1e6}),kid={bytes:Buffer.from([7]),source:'full'};let joins=0;
  terrain.tileInfo=async()=>kid;terrain.renderTile=async({join})=>{joins++;await new Promise(r=>setTimeout(r,10));return Buffer.concat(join);};
  const tiles=await Promise.all(Array.from({length:8},()=>terrain.tile512(14,10,20)));
  assert.equal(joins,1);assert.ok(tiles.every(t=>t===tiles[0]));
});
