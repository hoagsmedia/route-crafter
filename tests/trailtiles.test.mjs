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

test('trail tiles: trail lines and parking points share a cached layer with their map properties',async()=>{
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

test('trail tiles: outside the zoom range or without a trail service there is nothing to draw',async()=>{
  let called=false;const get=async()=>{called=true;throw Error('no');};
  assert.equal(await new TrailTiles(new DatabaseSync(':memory:'),{trails:'http://trails:8080',fetch:get}).tile(9,1,1),null);
  assert.equal(await new TrailTiles(new DatabaseSync(':memory:'),{trails:'',fetch:get}).tile(14,X,Y),null);
  assert.equal(await new TrailTiles(new DatabaseSync(':memory:'),{trails:'https://evil.example',fetch:get}).tile(14,X,Y),null);
  assert.equal(called,false);
});

test('trail tiles: a failing service serves the last good tile, and with none the error goes up',async()=>{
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

test('trail tiles: the outline of the covered regions, kept when the service is down',async()=>{
  let up=true;const get=async url=>up?service([])(url):Promise.reject(Error('down'));
  const tiles=new TrailTiles(new DatabaseSync(':memory:'),{trails:'http://trails:8080',fetch:get});
  const o=await tiles.outline();assert.equal(o.type,'MultiPolygon');assert.equal(o.coordinates.length,1);
  up=false;tiles.outlineAt=0;
  assert.deepEqual(await tiles.outline(),o);
  assert.deepEqual(await new TrailTiles(new DatabaseSync(':memory:')).outline(),{type:'MultiPolygon',coordinates:[]});
});

test('idle sweep expires empty and populated tiles on their own schedules',()=>{
  const db=new DatabaseSync(':memory:'),tiles=new TrailTiles(db),now=10*3600e3;
  const put=db.prepare('INSERT INTO trail_tiles VALUES(?,?,?)');
  put.run('old-empty',Buffer.alloc(0),now-600001);put.run('old-tile',Buffer.from('x'),0);put.run('fresh',Buffer.from('y'),now-600001);
  tiles.sweep(now);assert.deepEqual(db.prepare('SELECT key FROM trail_tiles').all().map(r=>r.key),['fresh']);db.close();
});
