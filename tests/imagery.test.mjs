import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {Imagery,tileURL,SEARCH} from '../lib/imagery.mjs';

const webp=Buffer.concat([Buffer.from('RIFF'),Buffer.alloc(4),Buffer.from('WEBPVP8 '),Buffer.alloc(16)]);
const json=(v,status=200)=>({ok:status<300,status,json:async()=>v,text:async()=>JSON.stringify(v),arrayBuffer:async()=>Buffer.from(JSON.stringify(v))});
const image=(body,status=200)=>({ok:status<300,status,arrayBuffer:async()=>body,text:async()=>''});
// A fake Planetary Computer: registration returns an id; tiles come from `tiles(url, n)`.
function fake(tiles){const calls={register:0,tiles:0};return {calls,fetcher:async(url,opts)=>{if(url.endsWith('/mosaic/register')){calls.register++;assert.deepEqual(JSON.parse(opts.body),SEARCH);return json({searchid:'pc1.test'+calls.register});}calls.tiles++;return tiles(url,calls.tiles);}};}

test('tile requests ask the newest-first NAIP mosaic for a WebP tile',()=>{
  const u=new URL(tileURL('pc1.abc',16,11450,25834));
  assert.equal(u.pathname,'/api/data/v1/mosaic/pc1.abc/tiles/WebMercatorQuad/16/11450/25834');assert.equal(u.searchParams.get('format'),'webp');assert.equal(u.searchParams.get('collection'),'naip');
  assert.deepEqual(SEARCH.sortby,[{field:'datetime',direction:'desc'}]);
});

test('tiles are fetched once, cached, and shared by concurrent requests; the mosaic is registered once',async()=>{
  const f=fake(async()=>{await new Promise(setImmediate);return image(webp);}),im=new Imagery(new DatabaseSync(':memory:'),{fetcher:f.fetcher});
  const [a,b]=await Promise.all([im.tile(16,1,2),im.tile(16,1,2)]);
  assert.equal(f.calls.tiles,1);assert.equal(a.type,'image/webp');assert.deepEqual(a.body,b.body);
  await im.tile(16,1,3);assert.equal(f.calls.register,1);
  assert.deepEqual((await im.tile(16,1,2)).body,webp);assert.equal(f.calls.tiles,2,'repeat reads come from SQLite');
});

test('no NAIP coverage is remembered as "no tile" without asking again',async()=>{
  const f=fake(async()=>json({error:{code:'ResourceNotFound',message:'No assets found for tile 12-700-1300'}},404)),im=new Imagery(new DatabaseSync(':memory:'),{fetcher:f.fetcher});
  assert.equal(await im.tile(12,700,1300),null);assert.equal(await im.tile(12,700,1300),null);assert.equal(f.calls.tiles,1);
});

test('an expired mosaic is registered again and the tile retried',async()=>{
  const f=fake(async(url,n)=>n===1?json({detail:'search not found'},404):image(webp)),im=new Imagery(new DatabaseSync(':memory:'),{fetcher:f.fetcher});
  assert.equal((await im.tile(15,5,5)).type,'image/webp');assert.equal(f.calls.register,2);
});

test('errors and non-images are retried once, never cached, and reported',async()=>{
  const f=fake(async(url,n)=>n===1?image(Buffer.from('<html>busy</html>')):image(Buffer.alloc(0),503)),im=new Imagery(new DatabaseSync(':memory:'),{fetcher:f.fetcher});
  await assert.rejects(im.tile(14,3,3),/temporarily unavailable/);assert.equal(f.calls.tiles,2);
  const db=new DatabaseSync(':memory:'),g=fake(async(url,n)=>n===1?image(Buffer.alloc(0),503):image(webp));
  assert.equal((await new Imagery(db,{fetcher:g.fetcher}).tile(14,3,3)).type,'image/webp');
});

test('zoom and tile numbers outside the served range are refused',async()=>{
  const im=new Imagery(new DatabaseSync(':memory:'),{fetcher:fake(async()=>image(webp)).fetcher});
  for(const [z,x,y] of [[11,0,0],[19,0,0],[12,-1,0],[12,4096,0],[12.5,0,0]])await assert.rejects(im.tile(z,x,y),/Invalid imagery tile/);
});

test('at most `concurrency` upstream requests run at once, and past its size budget the store drops the least used',async()=>{
  let active=0,peak=0;const db=new DatabaseSync(':memory:'),im=new Imagery(db,{budget:webp.length*3,concurrency:2,fetcher:fake(async()=>{active++;peak=Math.max(peak,active);await new Promise(setImmediate);active--;return image(webp);}).fetcher});
  await Promise.all([0,1,2,3,4,5].map(i=>im.tile(15,i,0)));assert.equal(peak,2);
  assert.ok(db.prepare('SELECT COUNT(*) n FROM naip_tiles').get().n<=3);
});

test('past the queue limit, imagery requests are refused with 503 instead of piling up',async()=>{
  const gate=Promise.withResolvers(),started=Promise.withResolvers();
  const im=new Imagery(new DatabaseSync(':memory:'),{concurrency:1,maxWaiting:1,fetcher:fake(async()=>{started.resolve();await gate.promise;return image(webp);}).fetcher});
  const a=im.tile(15,1,0),b=im.tile(15,2,0);await started.promise;
  await assert.rejects(im.tile(15,3,0),e=>e.status===503);
  gate.resolve();assert.equal((await a).type,'image/webp');assert.equal((await b).type,'image/webp');
});
