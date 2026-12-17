import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {gunzipSync} from 'node:zlib';
import {PbfReader} from 'pbf';
import {VectorTile} from '@mapbox/vector-tile';
import {TrailTiles,tileBox} from '../lib/trailtiles.mjs';

// z14 tile over a point near Big Bear
const lonlat=(lon,lat,z)=>[Math.floor((lon+180)/360*2**z),Math.floor((1-Math.log(Math.tan(lat*Math.PI/180)+1/Math.cos(lat*Math.PI/180))/Math.PI)/2*2**z)];
const [X,Y]=lonlat(-116.9,34.25,14);
const box=tileBox(14,X,Y),mid=[(box.w+box.e)/2,(box.s+box.n)/2];
const line={type:'Feature',properties:{name:'Pacific Crest Trail',kind:'path',source:'osm',rough:1,closed:0,extra:{no:1}},
  geometry:{type:'LineString',coordinates:[[box.w,mid[1]],[mid[0],mid[1]],[box.e,box.n]]}};
const service=(features,calls=[])=>async url=>{calls.push(url);if(url.endsWith('/outline'))return {ok:true,json:async()=>({type:'MultiPolygon',coordinates:[[[[0,0],[1,0],[1,1],[0,0]]]]})};
  return {ok:true,json:async()=>({type:'FeatureCollection',features})};};

test('trail lines and parking points share a cached layer with their map properties',async()=>{
  const lot={type:'Feature',geometry:{type:'Point',coordinates:mid},properties:{kind:'parking',name:'Pine Creek Lot'}};
  const calls=[],tiles=new TrailTiles(new DatabaseSync(':memory:'),{trails:'http://trails:8080',fetch:service([line,lot],calls)});
  const body=await tiles.tile(14,X,Y);
  const vt=new VectorTile(new PbfReader(gunzipSync(body)));
  assert.deepEqual(Object.keys(vt.layers),['trails']);
  const layer=vt.layers.trails;
  assert.equal(layer.length,2);
  const features=[layer.feature(0),layer.feature(1)];
  assert.deepEqual({...features.find(f=>f.type===2).properties},{name:'Pacific Crest Trail',kind:'path',source:'osm',rough:1,closed:0});
  assert.deepEqual({...features.find(f=>f.type===1).properties},lot.properties);
  assert.match(calls[0],/^http:\/\/trails:8080\/trails\?s=[-\d.]+&w=[-\d.]+&n=[-\d.]+&e=[-\d.]+$/);
  await tiles.tile(14,X,Y);
  assert.equal(calls.length,1,'second request served from the cache');
  const empty=new TrailTiles(new DatabaseSync(':memory:'),{trails:'http://trails:8080',fetch:service([])});
  assert.equal(await empty.tile(14,X,Y),null);
});

test('trail tiles stay empty outside the zoom range or without a service',async()=>{
  let called=false;const get=async()=>{called=true;throw Error('no');};
  assert.equal(await new TrailTiles(new DatabaseSync(':memory:'),{trails:'http://trails:8080',fetch:get}).tile(9,1,1),null);
  assert.equal(await new TrailTiles(new DatabaseSync(':memory:'),{trails:'',fetch:get}).tile(14,X,Y),null);
  assert.equal(await new TrailTiles(new DatabaseSync(':memory:'),{trails:'https://evil.example',fetch:get}).tile(14,X,Y),null);
  assert.equal(called,false);
});

test('a service failure returns the last good tile or propagates the error',async()=>{
  const db=new DatabaseSync(':memory:');let fail=false;
  const get=async url=>{if(fail)return {ok:false,status:503};return service([line])(url);};
  const tiles=new TrailTiles(db,{trails:'http://trails:8080',fetch:get});
  const good=await tiles.tile(14,X,Y);
  db.prepare('UPDATE trail_tiles SET fetched=0').run();fail=true;
  assert.deepEqual(await tiles.tile(14,X,Y),good);
  await assert.rejects(tiles.tile(14,X+1,Y),/503/);
  const bad=new TrailTiles(new DatabaseSync(':memory:'),{trails:'http://trails:8080',fetch:async()=>({ok:true,json:async()=>({oops:1})})});
  await assert.rejects(bad.tile(14,X,Y),/not a trail layer/);
});

test('coverage outlines survive a service outage',async()=>{
  let up=true;const get=async url=>up?service([])(url):Promise.reject(Error('down'));
  const tiles=new TrailTiles(new DatabaseSync(':memory:'),{trails:'http://trails:8080',fetch:get});
  const o=await tiles.outline();assert.equal(o.type,'MultiPolygon');assert.equal(o.coordinates.length,1);
  up=false;tiles.outlineAt=0;
  assert.deepEqual(await tiles.outline(),o);
  assert.deepEqual(await new TrailTiles(new DatabaseSync(':memory:')).outline(),{type:'MultiPolygon',coordinates:[]});
});

const hour=3600e3;
test('idle sweep retains stale empty and populated tiles for 48 hours',()=>{
  const db=new DatabaseSync(':memory:'),tiles=new TrailTiles(db),now=50*hour;
  const put=db.prepare('INSERT INTO trail_tiles VALUES(?,?,?)');
  for(const age of [1,7,49]){
    put.run('empty'+age,Buffer.alloc(0),now-age*hour);put.run('tile'+age,Buffer.from('x'),now-age*hour);
  }
  tiles.sweep(now);assert.deepEqual(db.prepare('SELECT key FROM trail_tiles ORDER BY key').all().map(r=>r.key),['empty1','empty7','tile1','tile7']);db.close();
});

function delayed(){
  let now=0,calls=0,gate;
  const tiles=new TrailTiles(new DatabaseSync(':memory:'),{trails:'http://trails:8080',now:()=>now,fetch:()=>{
    calls++;gate=Promise.withResolvers();return gate.promise;
  }});
  return {tiles,advance:ms=>now+=ms,calls:()=>calls,answer:value=>gate.resolve({ok:true,json:async()=>value}),fail:()=>gate.reject(Error('offline'))};
}

test('stale tiles return before a shared refresh, keep good bytes on failure and wait after 48 hours',async()=>{
  const {tiles,advance,calls,answer,fail}=delayed(),read=()=>tiles.tile(14,X,Y);
  const first=read();answer({features:[line]});const old=await first;
  advance(7*hour);
  assert.deepEqual(await Promise.all([read(),read()]),[old,old]);assert.equal(calls(),2);
  const refresh=[...tiles.pending.values()];answer({features:[{...line,properties:{kind:'road'}}]});await Promise.all(refresh);
  const fresh=await read();assert.notDeepEqual(fresh,old);assert.equal(calls(),2);
  advance(7*hour);assert.deepEqual(await read(),fresh);advance(5000);fail();
  await Promise.all(tiles.pending.values());
  advance(59999);assert.deepEqual(await read(),fresh);assert.equal(calls(),3);
  advance(1);assert.deepEqual(await read(),fresh);assert.equal(calls(),4);fail();
  await Promise.all(tiles.pending.values());
  advance(42*hour);let done=false;const wait=read().then(v=>{done=true;return v;});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(done,false);
  answer({features:[]});assert.equal(await wait,null);
  advance(599999);assert.equal(await read(),null);assert.equal(calls(),5);
  advance(1);assert.equal(await read(),null);assert.equal(calls(),6);
  answer({features:[line]});await Promise.all(tiles.pending.values());assert.deepEqual(await read(),old);
});

test('only four stale rebuilds run at once, without queuing overflow or blocking misses',async()=>{
  const db=new DatabaseSync(':memory:'),gates=[];
  const tiles=new TrailTiles(db,{trails:'http://trails:8080',now:()=>7*hour,fetch:()=>{
    const gate=Promise.withResolvers();gates.push(gate);return gate.promise;
  }});
  const read=i=>tiles.tile(14,X+i,Y),answer={ok:true,json:async()=>({features:[]})};
  for(let i=0;i<6;i++)db.prepare('INSERT INTO trail_tiles VALUES(?,?,?)').run(`14/${X+i}/${Y}`,Buffer.from([i]),0);
  for(let i=0;i<6;i++)assert.deepEqual(await read(i),Buffer.from([i]));
  assert.equal(gates.length,4);
  const cold=read(6);assert.equal(gates.length,5);gates[4].resolve(answer);assert.equal(await cold,null);
  gates[0].reject(Error('offline'));await tiles.pending.get(`14/${X}/${Y}`);
  assert.deepEqual(await read(0),Buffer.from([0]));assert.equal(gates.length,5);
  await read(4);assert.equal(gates.length,6,'another key can take the released slot');
  gates[1].resolve(answer);await tiles.pending.get(`14/${X+1}/${Y}`);
  await read(5);assert.equal(gates.length,7);
  for(const gate of gates)gate.resolve(answer);
  await Promise.all(tiles.pending.values());db.close();
});

test('outline waits for the first answer and shares one background refresh thereafter',async()=>{
  const {tiles,advance,calls,answer}=delayed(),a={type:'MultiPolygon',coordinates:[]},b={...a,coordinates:[[]]};
  const first=Promise.all([tiles.outline(),tiles.outline()]);assert.equal(calls(),1);
  answer(a);assert.deepEqual(await first,[a,a]);
  advance(600e3);assert.deepEqual(await Promise.all([tiles.outline(),tiles.outline()]),[a,a]);assert.equal(calls(),2);
  answer(b);await tiles.outlineJob;assert.deepEqual(await tiles.outline(),b);assert.equal(calls(),2);
});

test('an initial outline failure backs off for a minute then waits for actual coverage',async()=>{
  const {tiles,advance,calls,answer,fail}=delayed(),coverage={type:'MultiPolygon',coordinates:[[]]};
  const first=tiles.outline();fail();assert.deepEqual((await first).coordinates,[]);
  advance(59999);assert.deepEqual((await tiles.outline()).coordinates,[]);assert.equal(calls(),1);
  advance(1);const retry=tiles.outline();answer(coverage);
  assert.deepEqual(await retry,coverage);assert.equal(calls(),2);
});
