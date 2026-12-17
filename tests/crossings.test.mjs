import test from 'node:test';
import assert from 'node:assert/strict';
import {crossings,extractStructures,structure} from '../lib/crossings.mjs';
import {fromOSMXML} from '../lib/network.mjs';

// A north-going route at lng -117 crosses east-west ways at the given latitudes (1e-4 deg ≈ 11 m).
const route=[{lat:32.95,lng:-117},{lat:32.96,lng:-117}];
const way=(id,lat,tags,lng0=-117.01,lng1=-116.99)=>({id,...structure(tags),coords:[[lat,lng0],[lat,lng1]]});

test('a route under a freeway bridge, through a culvert, and across an unmapped freeway',()=>{
  const s=[
    way(1,32.952,{highway:'motorway',ref:'I 8',bridge:'yes',layer:'1'}),
    way(2,32.9523,{highway:'motorway',ref:'I 8',bridge:'yes',layer:'1'}),// the other carriageway, ~33 m on
    way(3,32.955,{highway:'trunk',ref:'CA 67'}),
    {id:4,...structure({waterway:'stream',tunnel:'culvert'}),coords:[[32.9549,-117.0001],[32.9551,-116.9999]]},
    way(5,32.958,{highway:'motorway',ref:'SR 52'}),
    way(6,32.959,{highway:'residential',name:'Elm St'})];
  const c=crossings(route,s);
  assert.deepEqual(c.map(x=>[x.kind,x.via,x.name]),[['under','bridge','I 8'],['under','culvert','CA 67'],['unknown',null,'SR 52']]);
  // The bridge's deck comes along, so the map can draw the road over the trail beneath it; a culvert has none.
  assert.ok(Array.isArray(c[0].deck)&&c[0].deck.length>1&&c[0].deck.every(p=>p.length===2&&p.every(Number.isFinite)));assert.equal(c[1].deck,undefined);
  // The two carriageways are one crossing whose stretch covers both decks.
  assert.ok(c[0].from<c[0].along&&c[0].to-c[0].from>=33+2*25-2);
  assert.ok(Math.abs(c[0].lat-32.952)<1e-5&&Math.abs(c[0].lng+117)<1e-5);
});

test('a footbridge over a freeway is over; a road tunnel below is over; trails and minor roads are not structures',()=>{
  const s=[way(1,32.953,{highway:'motorway',ref:'I 15'}),{id:2,...structure({highway:'footway',bridge:'yes'}),coords:[[32.9528,-117],[32.9532,-117]]},
    way(3,32.957,{highway:'primary',name:'Tunnel Rd',tunnel:'yes',layer:'-1'})];
  assert.deepEqual(crossings(route,s).map(x=>[x.kind,x.via]),[['over','footbridge'],['over','tunnel']]);
  assert.equal(structure({highway:'path'}),null);assert.equal(structure({highway:'residential'}),null);assert.equal(structure({waterway:'stream'}),null);
  assert.equal(structure({railway:'rail'}).kind,'rail');
});

test('downloaded map data keeps bridges and freeways for crossings without adding them to the trail graph',()=>{
  const xml=`<osm><node id="1" lat="32.952" lon="-117.01"/><node id="2" lat="32.952" lon="-116.99"/><node id="3" lat="32.95" lon="-117"/><node id="4" lat="32.96" lon="-117"/>
    <way id="10"><nd ref="1"/><nd ref="2"/><tag k="highway" v="motorway"/><tag k="bridge" v="yes"/><tag k="ref" v="I 8"/></way>
    <way id="11"><nd ref="3"/><nd ref="4"/><tag k="highway" v="path"/></way></osm>`;
  const osm=fromOSMXML(xml);
  assert.deepEqual(osm.elements.filter(e=>e.type==='way').map(w=>w.id),[11]);
  assert.equal(osm.structures.length,1);assert.equal(crossings(route,osm.structures)[0].name,'I 8');
  assert.equal(extractStructures(osm.elements).length,0);
});

test('profiles ignore a culvert embankment inside a crossing stretch',async()=>{
  const {Terrain}=await import('../lib/terrain.mjs'),{DatabaseSync}=await import('node:sqlite');
  const t=new Terrain(new DatabaseSync(':memory:'));
  t.sample=async p=>({value:Math.abs(p.lat-32.955)<.0004?112:100,lidar:true});// a 10 m road fill around 32.955
  const plain=await t.profile(route),fixed=await t.profile(route,{spans:[[500,620]]});
  assert.ok(plain.gain>=10);assert.equal(fixed.gain,0);
});

test('walking over a road bridge is not "under" it; a dense track crossing under a bridge still is; distances match the app',async()=>{
  // A route that follows a service road across its own three-node bridge (shares the bridge nodes).
  const bridge={id:9,...structure({highway:'service',bridge:'yes',name:'Mill Rd bridge'}),coords:[[32.951,-117],[32.9512,-117],[32.9514,-117]]};
  const along=[{lat:32.95,lng:-117},{lat:32.951,lng:-117},{lat:32.9512,lng:-117},{lat:32.9514,lng:-117},{lat:32.953,lng:-117}];
  assert.deepEqual(crossings(along,[bridge]),[]);
  // A GPS track with ~4 m spacing passing under an east-west freeway bridge.
  const dense=[];for(let i=0;i<=60;i++)dense.push({lat:32.95+i*0.00004,lng:-117});
  const deck=way(1,32.9512,{highway:'motorway',ref:'I 8',bridge:'yes'});
  const c=crossings(dense,[deck]);assert.equal(c.length,1);assert.equal(c[0].kind,'under');
  const {distance}=await import('../lib/geo.mjs');const truth=distance([dense[0],{lat:32.9512,lng:-117}]);
  assert.ok(Math.abs(c[0].along-truth)<1.5,`along ${c[0].along} vs ${truth}`);
});

test('a trail crossing a railway at a shared node still warns',()=>{
  const rail={id:7,...structure({railway:'rail',name:'Coast line'}),coords:[[32.952,-117.01],[32.952,-117],[32.952,-116.99]]};
  const trail=[{lat:32.95,lng:-117},{lat:32.952,lng:-117},{lat:32.954,lng:-117}];// shares the railway's middle node
  const c=crossings(trail,[rail]);assert.equal(c.length,1);assert.equal(c[0].kind,'unknown');assert.equal(c[0].name,'Coast line');
});

import {passages} from '../lib/crossings.mjs';
test('a track that drifts across a highway beside a mapped footway tunnel is redrawn through the tunnel',()=>{
  // An east–west freeway at lat 32.95; a footway tunnel under it at lng -117.0000; the track crosses 60 m east.
  const fwy={id:1,...structure({highway:'motorway',ref:'I 15'}),coords:[[32.95,-117.01],[32.95,-116.99]]};
  const tunnel={id:2,...structure({highway:'footway',tunnel:'yes'}),coords:[[32.9497,-117.0000],[32.9503,-117.0000]]};
  const east=-117.0000+60/(111320*Math.cos(32.95*Math.PI/180));
  const track=Array.from({length:41},(_,i)=>({lat:32.948+i*.0001,lng:i>15&&i<25?east:-117.0000+(i<=15?0:0)}));
  const found=crossings(track,[fwy,tunnel]);assert.ok(found.length>=1);
  const out=passages(track,found,[fwy,tunnel],[{coords:tunnel.coords,tunnel:true}]);const c=out.find(x=>x.swap);
  assert.ok(c,'a swap through the tunnel');assert.equal(c.kind,'under');
  assert.ok(c.swap.path.every(([lat,lng])=>Math.abs(lng+117)<1e-5),'the redrawn stretch follows the tunnel');
  // A track already through the passage is left alone.
  const straight=Array.from({length:41},(_,i)=>({lat:32.948+i*.0001,lng:-117.0000}));
  assert.ok(!passages(straight,crossings(straight,[fwy,tunnel]),[fwy,tunnel],[{coords:tunnel.coords,tunnel:true}]).some(x=>x.swap));
  // A plain path crossing at grade (not a tunnel, the road not a bridge) is not a passage; nor is a footbridge.
  assert.ok(!passages(track,found,[fwy],[{coords:tunnel.coords,tunnel:false}]).some(x=>x.swap));
  assert.ok(!passages(track,[{...found[0],kind:'over',via:'footbridge'}],[fwy,tunnel],[{coords:tunnel.coords,tunnel:true}]).some(x=>x.swap));
});
test('a track on a mapped level crossing is not moved to a tunnel nearby',()=>{
  const rail={id:5,...structure({railway:'rail',name:'Railway'}),coords:[[32.95,-117.01],[32.95,-116.99]]};
  const east=-117.0000+60/(111320*Math.cos(32.95*Math.PI/180));
  const tunnel={coords:[[32.9497,-117.0000],[32.9503,-117.0000]],tunnel:true},path={coords:[[32.9497,east],[32.9503,east]],tunnel:false};
  const track=Array.from({length:41},(_,i)=>({lat:32.948+i*.0001,lng:east}));
  const found=crossings(track,[rail]);assert.equal(found[0]?.kind,'unknown');
  assert.ok(!passages(track,found,[rail],[tunnel,path]).some(x=>x.swap),'kept on the level crossing');
});

test('a failed crossings lookup is asked again; a refused one is remembered',async t=>{
  t.after(()=>delete globalThis.window);
  globalThis.window={addEventListener(){},dispatchEvent(){}};
  const answers=[()=>{throw new TypeError('offline');},()=>new Response('busy',{status:503}),()=>Response.json({crossings:[{kind:'over'}]}),()=>new Response('{}',{status:400})];
  let asked=0;const fetch0=globalThis.fetch;globalThis.fetch=async()=>answers[asked++]();t.after(()=>{globalThis.fetch=fetch0;});
  const {crossingsOf}=await import('../public/crossings.js');
  const line=[{lat:32.9,lng:-117},{lat:32.91,lng:-117}];
  assert.deepEqual((await crossingsOf(line)).list,[]);assert.deepEqual((await crossingsOf(line)).list,[]);
  assert.deepEqual((await crossingsOf(line)).list,[{kind:'over'}]);assert.deepEqual((await crossingsOf(line)).list,[{kind:'over'}]);assert.equal(asked,3);
  const other=[{lat:33,lng:-117},{lat:33.01,lng:-117}];
  assert.deepEqual((await crossingsOf(other)).list,[]);assert.deepEqual((await crossingsOf(other)).list,[]);assert.equal(asked,4);
});
