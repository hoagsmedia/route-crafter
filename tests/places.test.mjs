import {test} from 'node:test';
import assert from 'node:assert/strict';
import {destinationOf,composeName} from '../public/route-edit.js';
import {placesFromXML,placeKind} from '../lib/places.mjs';

const at=(lat,lng,min)=>({lat,lng,time:new Date(Date.UTC(2026,10,16,12,0)+min*60000).toISOString()});
// Walk ~600 m north, stay 10 minutes at the shop, walk back.
const shopWalk=[...Array.from({length:7},(_,i)=>at(32.7+i*.001,-117.2,i)),...Array.from({length:10},(_,i)=>at(32.706+(i%2)*.00005,-117.2,7+i)),...Array.from({length:7},(_,i)=>at(32.706-i*.001,-117.2,18+i))];

test('the place a walk lingered at, farthest from the start, is its destination',()=>{
  const d=destinationOf(shopWalk);assert.ok(Math.abs(d.lat-32.706)<.0002&&Math.abs(d.lng+117.2)<.0002,JSON.stringify(d));
});
test('a pause near where you stopped counts as a stay (went in, came back out)',()=>{
  const pts=[at(32.7,-117.2,0),at(32.703,-117.2,3),at(32.706,-117.2,6),at(32.70602,-117.2,20),at(32.703,-117.2,23),at(32.7,-117.2,26)];
  const d=destinationOf(pts);assert.ok(Math.abs(d.lat-32.706)<.0002,JSON.stringify(d));
});
test('without stops: a one-way walk ends at its destination; a loop walked without stopping has none',()=>{
  const oneWay=Array.from({length:8},(_,i)=>at(32.7+i*.001,-117.2,i));assert.deepEqual(destinationOf(oneWay),oneWay.at(-1));
  const loop=[[0,0],[.003,0],[.003,.003],[0,.003],[0,0]].map(([a,b],i)=>at(32.7+a,-117.2+b,i*3));assert.equal(destinationOf(loop),null);
});
test('names: summits first, then the place, then trails; long outings are hikes',()=>{
  const place={name:'Sandwich Shop',kind:'shop'};
  assert.equal(composeName({place,length:1200}),'Walk to Sandwich Shop');
  assert.equal(composeName({place,length:14000}),'Hike to Sandwich Shop');
  assert.equal(composeName({place,trails:[{name:'Bay Trail',m:900}],length:1200}),'Walk to Sandwich Shop');
  assert.equal(composeName({place,peaks:[{name:'Cowles Mountain',ele:483}]}),'Cowles Mountain');
});
test('places: named shops and cafés (nodes and buildings), not parking or unnamed ones',()=>{
  const xml=`<osm><node id="1" lat="32.706" lon="-117.2"><tag k="shop" v="deli"/><tag k="name" v="Sandwich Shop"/></node>
  <node id="2" lat="32.7061" lon="-117.2"><tag k="amenity" v="parking"/><tag k="name" v="Lot"/></node>
  <node id="3" lat="32.7062" lon="-117.2"><tag k="amenity" v="cafe"/></node>
  <node id="4" lat="32.707" lon="-117.201"/><node id="5" lat="32.707" lon="-117.199"/>
  <way id="9"><nd ref="4"/><nd ref="5"/><tag k="amenity" v="cafe"/><tag k="name" v="Corner Café"/></way></osm>`;
  const list=placesFromXML(xml);
  assert.deepEqual(list.map(p=>p.name),['Sandwich Shop','Corner Café']);
  assert.ok(Math.abs(list[1].lng+117.2)<1e-9);
  assert.equal(placeKind({name:'X',amenity:'toilets'}),null);
});
