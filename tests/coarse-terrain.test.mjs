import test from 'node:test';
import assert from 'node:assert/strict';
import {fromCoarse,standIn,fallbackGround,sharedTile,coarseTiles} from '../public/carve.js';

const SIZE=256,height=(d,i,j)=>{const k=(j*SIZE+i)*4;return d[k]*256+d[k+1]+d[k+2]/256-32768;};
// A coarse tile whose ground climbs 1 m per pixel eastwards from 1000 m.
function slope(){const d=new Uint8ClampedArray(SIZE*SIZE*4);for(let j=0;j<SIZE;j++)for(let i=0;i<SIZE;i++){const v=1000+i+32768,k=(j*SIZE+i)*4;d[k]=Math.floor(v/256);d[k+1]=v%256;d[k+3]=255;}return d;}

test('coarse ground is cut to the detailed tile with heights interpolated',()=>{
  // Three zooms in, tile (5,2) of the coarse tile's 8×8: its west edge is 5/8 of the way across (pixel 160).
  const out=fromCoarse(slope(),3,5,2);
  assert.ok(Math.abs(height(out,0,10)-(1000+160-.4375))<.01);assert.ok(Math.abs(height(out,255,200)-(1000+160+31.4375))<.01);
  for(let k=3;k<out.length;k+=4096)assert.equal(out[k],255);
});
test('the nearest warmed ancestor stands in; none means no stand-in',()=>{
  const tiles=new Map([['10/163/395',slope()]]);
  assert.ok(standIn(13,163*8+5,395*8+2,tiles));assert.ok(standIn(11,163*2,395*2+1,tiles));
  assert.equal(standIn(13,0,0,tiles),null);assert.equal(standIn(10,163,395,tiles),null);
});
test('a failed tile takes real coarser ground (warmed, or one ancestor fetched), never level ground',async()=>{
  const tiles=new Map([['10/163/395',slope()]]);let asked=[];
  const none=async(...t)=>{asked.push(t.join('/'));return null;};
  // Warmed ancestor: used as is, nothing fetched.
  const warmed=await fallbackGround(13,163*8+5,395*8+2,none,tiles);assert.ok(Math.abs(height(warmed,0,0)-(1000+160-.4375))<.01);assert.deepEqual(asked,[]);
  // Nothing warmed: one ancestor three zooms out is fetched, used and kept.
  const fresh=new Map(),got=await fallbackGround(14,2000,3000,async(...t)=>{asked.push(t.join('/'));return slope();},fresh);
  assert.deepEqual(asked,['11/250/375']);assert.ok(height(got,128,128)>=1000);assert.ok(fresh.has('11/250/375'));
  // Truly nothing (the coarse fetch fails too, or throws): no tile at all rather than a sea-level plain.
  assert.equal(await fallbackGround(14,1,1,none,new Map()),null);
  assert.equal(await fallbackGround(14,1,1,async()=>{throw Error('offline');},new Map()),null);
  assert.equal(await fallbackGround(0,0,0,none,new Map()),null);
});
test('a cancelled tile is an AbortError, not a failure, and does not cancel the other asker\'s download',async()=>{
  let release,aborted=false,calls=0;
  const get=(url,signal,sent)=>{calls++;sent();signal.addEventListener('abort',()=>{aborted=true;});
    return new Promise((resolve,reject)=>{release=()=>resolve(new Response('png',{headers:{'Cache-Control':'max-age=5','X-Terrain-Mended':'1'}}));signal.addEventListener('abort',()=>reject(signal.reason));});};
  const a=new AbortController(),b=new AbortController();
  const first=sharedTile('/t/1',a.signal,get),second=sharedTile('/t/1',b.signal,get);
  assert.equal(calls,1);await first.sent;// one download for both, and it has been sent
  a.abort();await assert.rejects(first.done,e=>e.name==='AbortError');assert.equal(aborted,false);
  release();const tile=await second.done;assert.equal(tile.cacheControl,'max-age=5');assert.equal(tile.mended,true);assert.equal(await tile.blob.text(),'png');
  // Everyone gone: the download stops, unless it was asked to be kept (a stand-in is showing meanwhile).
  const c=new AbortController(),third=sharedTile('/t/2',c.signal,get);c.abort();await assert.rejects(third.done,e=>e.name==='AbortError');assert.equal(aborted,true);
  aborted=false;const d=new AbortController(),kept=sharedTile('/t/3',d.signal,get);kept.keep();d.abort();await assert.rejects(kept.done,e=>e.name==='AbortError');assert.equal(aborted,false);release();
  // A server error is a result to act on (stand-in, retry), told apart from a cancel.
  const busy=await sharedTile('/t/4',new AbortController().signal,async(u,s,sent)=>{sent();return new Response('',{status:503});}).done;assert.deepEqual(busy,{status:503});
});
test('warming asks for at most nine coarse tiles, three zooms out, around the place',()=>{
  const tiles=coarseTiles(-118.2923,36.5786,13.4);// Mt Whitney
  assert.equal(tiles.length,9);assert.ok(tiles.every(([z])=>z===11));
  assert.equal(new Set(tiles.map(t=>t.join('/'))).size,9);
  assert.equal(coarseTiles(0,0,1).length,1);assert.ok(coarseTiles(179.99,84,6).length<=9);
});
test('a pitched view warms its whole footprint, nearest first, sixteen at most',()=>{
  // Looking north from Whitney: the footprint runs far towards the horizon.
  const centre=coarseTiles(-118.2923,36.5786,13.4)[0],far=coarseTiles(-118.2923,36.5786,13.4,{west:-118.6,south:36.52,east:-118.0,north:37.6});
  assert.equal(far.length,16);assert.deepEqual(far[0],centre);assert.ok(far.every(([z])=>z===11));
  assert.ok(Math.min(...far.map(t=>t[2]))<centre[2]-1);// rows well north of the 3×3 block
  const d=t=>Math.hypot(t[1]-centre[1],t[2]-centre[2]);for(let i=1;i<far.length;i++)assert.ok(d(far[i])>=d(far[i-1]));
  // A small flat view asks for what it covers; a broken or date-line-crossing area falls back to the 3×3 block.
  assert.equal(coarseTiles(-118.2923,36.5786,13.4,{west:-118.30,south:36.57,east:-118.28,north:36.59}).length,1);
  assert.equal(coarseTiles(-118.2923,36.5786,13.4,{west:170,south:36,east:-170,north:37}).length,9);
  assert.equal(coarseTiles(-118.2923,36.5786,13.4,{west:NaN,south:0,east:0,north:0}).length,9);
});

test('a request made just after a download was dropped starts its own, not joining the abort',async()=>{
  let calls=0;const get=async(url,signal,sent)=>{calls++;sent();await new Promise((resolve,reject)=>{signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true});setTimeout(resolve,20);});return new Response('x');};
  const a=new AbortController(),first=sharedTile('/t/race',a.signal,get);a.abort();
  const second=sharedTile('/t/race',undefined,get);
  await assert.rejects(first.done,e=>e.name==='AbortError');
  assert.ok((await second.done).blob,'the second caller gets the tile');assert.equal(calls,2);
});
