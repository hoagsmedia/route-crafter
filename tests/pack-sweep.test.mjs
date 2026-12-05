import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sweepPackTiles} from '../public/packs.js';

test('full sweep waits for every account and preserves shared and relative URLs',async t=>{
  globalThis.location={origin:'https://home.example'};t.after(()=>delete globalThis.location);
  const urls=['a','b','orphan'].map(path=>new Request(location.origin+'/'+path));
  const removed=[],cache={keys:async()=>urls,delete:r=>removed.push(r.url)};
  const lists={names:async()=>['a','b'],read:async name=>[{urls:name==='a'?['/a']:['/a','/b']}]};
  await sweepPackTiles(cache,lists);
  assert.deepEqual(removed,[urls[2].url]);removed.length=0;
  for(const bad of [()=>[{}],()=>{throw Error('unreadable');}]){
    await sweepPackTiles(cache,{...lists,read:n=>n==='b'?bad():lists.read(n)}).catch(()=>{});
    assert.deepEqual(removed,[]);
  }
});
