import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {BasemapAssets,assetPath} from '../lib/assets.mjs';

test('only font ranges and Protomaps sprite files are accepted',()=>{
  assert.equal(assetPath('fonts/Noto%20Sans%20Regular/0-255.pbf'),'fonts/Noto Sans Regular/0-255.pbf');
  assert.equal(assetPath('fonts/Noto%20Sans%20Regular,Noto%20Sans%20Devanagari%20Regular%20v1/256-511.pbf'),'fonts/Noto Sans Regular,Noto Sans Devanagari Regular v1/256-511.pbf');
  assert.equal(assetPath('sprites/v4/light@2x.png'),'sprites/v4/light@2x.png');
  for(const bad of ['fonts/Noto%20Sans/0-100.pbf','fonts/Noto%20Sans/1-256.pbf','fonts/..%2F..%2Fetc/0-255.pbf','sprites/v4/evil.json','sprites/v4/light.svg','%E0%A4%A','../server.mjs'])
    assert.equal(assetPath(bad),null,bad);
});

test('assets are fetched once from basemaps-assets and then served from SQLite',async()=>{
  const urls=[];const assets=new BasemapAssets(new DatabaseSync(':memory:'),{fetcher:async url=>{urls.push(url);return {ok:true,status:200,arrayBuffer:async()=>Buffer.from('glyphs')};}});
  const a=await assets.get('fonts/Noto Sans Regular/0-255.pbf'),b=await assets.get('fonts/Noto Sans Regular/0-255.pbf');
  assert.equal(urls.length,1);assert.equal(urls[0],'https://protomaps.github.io/basemaps-assets/fonts/Noto%20Sans%20Regular/0-255.pbf');
  assert.equal(a.type,'application/x-protobuf');assert.deepEqual(b.body,Buffer.from('glyphs'));
});

test('a missing upstream asset is a 404, other failures a 502, and neither is cached',async()=>{
  let status=404;const assets=new BasemapAssets(new DatabaseSync(':memory:'),{fetcher:async()=>({ok:false,status})});
  await assert.rejects(assets.get('sprites/v4/dark.json'),e=>e.status===404);status=500;await assert.rejects(assets.get('sprites/v4/dark.json'),e=>e.status===502);
});
