import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {weighedCache} from '../lib/tracks.mjs';
import {Networks} from '../lib/network.mjs';
import {addDetected} from '../lib/detected.mjs';

test('a weighed cache drops the least recently used past its weight or count, and always keeps the newest',()=>{
  const c=weighedCache(10,3);
  c.set('a',1,4);c.set('b',2,4);c.get('a');c.set('c',3,4);// 12 > 10: b (least recently used) goes
  assert.equal(c.get('b'),undefined);assert.equal(c.get('a'),1);assert.equal(c.get('c'),3);
  c.set('d',4,1);c.set('e',5,1);// four entries > 3: the oldest goes
  assert.equal(c.get('a'),undefined);assert.deepEqual(['c','d','e'].map(k=>c.get(k)),[3,4,5]);
  c.set('huge',6,100);assert.equal(c.get('huge'),6,'the newest stays even over budget');assert.equal(c.get('e'),undefined);
  c.set('x',{n:1},1);c.prune(v=>v?.n===1);assert.equal(c.get('x'),undefined);
  // A walked-track list weighs every point it holds, its own and shared ones alike.
  const tracks=weighedCache(5);tracks.set('mine',[1,2,3],3);tracks.set('theirs',[1,2,3],3);assert.equal(tracks.get('mine'),undefined);
});

test('the area memo defaults to 24 million characters and says which areas it still holds, sidewalk copies included',async t=>{
  assert.equal(new Networks(new DatabaseSync(':memory:')).memoChars,24e6);
  assert.equal(new Networks(new DatabaseSync(':memory:'),{memoMB:5}).memoChars,5e6);
  const xml=`<osm><node id="1" lat="32.95" lon="-117"/><node id="2" lat="32.96" lon="-117"/><way id="10"><nd ref="1"/><nd ref="2"/><tag k="highway" v="path"/></way></osm>`;
  t.mock.method(globalThis,'fetch',async()=>new Response(xml));
  const detected={lines:[[{lat:32.95003,lng:-117.0001},{lat:32.95997,lng:-117.0001}]],current(){return this.lines;},add(elements,bounds){return addDetected(elements,this.lines,bounds);}};
  const n=new Networks(new DatabaseSync(':memory:'),{detected});
  const a=await n.get([{lat:32.955,lng:-117}]),marked=await n.get([{lat:32.955,lng:-117}],{sidewalks:true});
  assert.notEqual(marked,a);assert.ok(n.holds(a)&&n.holds(marked));assert.ok(n.chars(marked)>0);assert.equal(n.chars(marked),n.chars(a));
  // Squeeze the memo to one area: the first leaves, and so does its sidewalk copy.
  n.memoChars=1;await n.get([{lat:33.5,lng:-117}]);
  assert.equal(n.holds(a),false);assert.equal(n.holds(marked),false);assert.equal(n.chars(a),0);
});
