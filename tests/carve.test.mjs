import test from 'node:test';
import assert from 'node:assert/strict';
import {carve} from '../public/carve.js';
import {bridgeSpans} from '../public/structures3d.js';

const z=17, x=23000, y=52800, size=256, world=size*2**z;
const point=(px,py)=>[(x*size+px)/world*360-180,Math.atan(Math.sinh(Math.PI*(1-2*(y*size+py)/world)))*180/Math.PI];
const bridge=(a,b)=>({properties:{is_bridge:true,kind:'major_road'},geometry:{type:'LineString',coordinates:[point(...a),point(...b)]}});
const height=(data,i,j)=>{const k=4*(size*j+i);return data[k]*256+data[k+1]+data[k+2]/256-32768;};
function tile(surface,dx=0,dy=0){
  const data=new Uint8ClampedArray(size*size*4),heights=new Float32Array(size*size);
  for(let j=0;j<size;j++)for(let i=0;i<size;i++){
    const h=surface(dx*size+i+.5,dy*size+j+.5),v=Math.round((h+32768)*256),idx=j*size+i;
    heights[idx]=v/256-32768;
    data.set([v>>>16,(v>>>8)&255,v&255,255],idx*4);
  }
  return {data,heights};
}

test('two joined bridge-tagged road pieces beside a drainage ditch leave a gentle diagonal slope intact',()=>{
  const spans=bridgeSpans([bridge([20,20],[135,135]),bridge([135,135],[235,235])]);
  assert.equal(spans.length,1);
  assert.ok(spans[0].total>290);
  const dem=tile((i,j)=>100+.02*i+.015*j-(Math.abs((j-i)/Math.SQRT2-30)<3?16:0));
  const before=dem.data.slice();
  carve(dem.data,z,x,y,spans);
  assert.equal(height(dem.data,128,128),height(before,128,128));
  assert.deepEqual(dem.data,before);
});

test('short spans seat a 5% approach grade and leave the hillside and ditch under midspan intact',()=>{
  const spans=bridgeSpans([bridge([108,128],[148,128])]);
  for(const grade of [0,.05,.2]){
    const dem=tile((i,j)=>100+grade*(i-128)-(Math.abs(j-158)<3?14:0));
    const before=dem.data.slice();
    assert.equal(carve(dem.data,z,x,y,spans),grade!==0);
    for(let j=80;j<180;j++)assert.equal(height(dem.data,128,j),height(before,128,j));
    if(grade===.05)assert.equal(height(dem.data,108,128),height(dem.data,148,128));
    if(grade===.2)assert.equal(height(dem.data,108,128)-height(before,108,128),1.5);
  }
});

test('confirmed fill seats both abutments to the deck even beyond 1.5 m',()=>{
  const spans=bridgeSpans([bridge([108,128],[148,128])]);
  const dem=tile((i,j)=>Math.abs(j-128)<10?110+.2*(i-128):90);
  const before=height(dem.data,108,128);
  assert.ok(carve(dem.data,z,x,y,spans));
  assert.equal(height(dem.data,108,128),height(dem.data,148,128));
  assert.ok(height(dem.data,108,128)-before>3);
});

test('at-grade approaches carve a sustained depressed crossing under short and long spans',()=>{
  for(const ends of [[100,156],[44,212]])for(const extent of [30,100]){
    const spans=bridgeSpans([bridge([ends[0],128],[ends[1],128])]);
    const dem=tile((i,j)=>Math.abs(i-128)<15&&Math.abs(j-128)>8&&Math.abs(j-128)<extent?92:100);
    assert.equal(carve(dem.data,z,x,y,spans),extent===100);
    assert.equal(height(dem.data,128,128),extent===100?92:100);
    assert.equal(height(dem.data,105,128),100);
  }
});

test('depth is limited by both ten metres and the deck clearance',()=>{
  const spans=bridgeSpans([bridge([92,128],[164,128])]);
  for(const [deck,expected] of [[125,110],[105,115]]){
    const dem=tile((i,j)=>Math.abs(j-128)>12?100:(i>110&&i<145?120:deck));
    assert.equal(carve(dem.data,z,x,y,spans),true);
    assert.equal(height(dem.data,128,128),expected);
  }
});

test('a long tagged road needs fill along the whole opening',()=>{
  const spans=bridgeSpans([bridge([44,128],[212,128])]);
  for(const notch of [true,false]){
    const dem=tile((i,j)=>i>=42&&i<=214&&Math.abs(j-128)<12&&!(notch&&i>135&&i<144)?108:100);
    assert.equal(carve(dem.data,z,x,y,spans),!notch);
    assert.equal(height(dem.data,118,128),notch?108:100);
  }
});

test('two tiles exactly match the same raised crossing rendered inside one tile',()=>{
  // A diagonal grade under an east–west bridge. Move it by precisely half a tile
  // to compare both sides of the DEM boundary byte for byte against the interior.
  const surface=(i,j)=>100+(i-256)/32+(j-128)/16+(Math.abs(j-128)<12&&Math.abs(i-256)<35?8:0);
  const span=bridgeSpans([bridge([226,128],[286,128])]);
  const west=tile(surface),east=tile(surface,1);
  const ref=tile((i,j)=>surface(i+128,j));
  const mid=bridgeSpans([bridge([98,128],[158,128])]);
  assert.ok(carve(ref.data,z,x,y,mid));
  assert.ok(carve(west.data,z,x,y,span,(dx,dy)=>dx===1&&dy===0?east.heights:null));
  assert.ok(carve(east.data,z,x+1,y,span,(dx,dy)=>dx===-1&&dy===0?west.heights:null));
  for(let j=92;j<164;j++){
    assert.deepEqual(west.data.slice((j*size+200)*4,(j+1)*size*4),ref.data.slice((j*size+72)*4,(j*size+128)*4));
    assert.deepEqual(east.data.slice(j*size*4,(j*size+56)*4),ref.data.slice((j*size+128)*4,(j*size+184)*4));
  }
});

test('one unavailable corner tile disables the span and both seats on every adjoining tile',()=>{
  const span=bridgeSpans([bridge([237,245],[275,245])]);
  const surface=(i,j)=>100+i/64+(Math.abs(j-245)<10?8:0);
  const tiles=new Map();
  for(const [dx,dy] of [[0,0],[1,0],[0,1]])tiles.set([dx,dy].join(','),tile(surface,dx,dy));
  for(const [dx,dy] of [[0,0],[1,0],[0,1]]){
    const dem=tiles.get([dx,dy].join(','));
    assert.equal(carve(dem.data,z,x+dx,y+dy,span,(a,b)=>tiles.get([dx+a,dy+b].join(','))?.heights),false);
  }
});

test('production bridge spans retain transport kinds, ramps and explicit exclusions',()=>{
  for(const [props,allowed] of [
    [{kind:'highway',is_link:true},true],[{kind:'path'},true],[{kind:'rail'},true],
    [{kind:'pipeline'},false],[{kind:'waterway',kind_detail:'aqueduct'},false],[{kind:'other'},false],
    [{kind:'highway',man_made:'pipeline'},false],[{kind:'minor_road',man_made:'pier'},false],
    [{kind:'path',footway:'boardwalk'},false]
  ]){
    const feature=bridge([100,128],[150,128]);
    Object.assign(feature.properties,props);
    const dem=tile((i,j)=>100+(Math.abs(j-128)<10?8:0));
    assert.equal(carve(dem.data,z,x,y,bridgeSpans([feature])),allowed,JSON.stringify(props));
    assert.equal(height(dem.data,128,128),allowed?100:108);
  }
});

function dateLineBridge(a,b){
  const n=2**z,span=bridge(a,b);
  span.geometry.coordinates=span.geometry.coordinates.map(([lng,lat])=>[((lng+180+(n-1-x)*360/n)%360)-180,lat]);
  return span;
}

test('an antimeridian crossing uses the neighbouring world tile on each side',()=>{
  const n=2**z,spans=bridgeSpans([dateLineBridge([236,128],[276,128])]);
  const surface=(i,j)=>Math.abs(j-128)<10?108:100;
  const west=tile(surface),east=tile(surface,1);
  for(const [tx,dem,offset,other,pixel] of [[n-1,west,1,east,255],[0,east,-1,west,0]]){
    assert.ok(carve(dem.data,z,tx,y,spans,(dx,dy)=>dx===offset&&dy===0?other.heights:null));
    assert.equal(height(dem.data,pixel,128),100);
  }
});

test('the protocol retries a 503 and stopgap with backoff and refreshes both tiles on recovery',async t=>{
  const {carvedTerrain}=await import('../public/carve.js');
  let protocol,available=false,requests=0;
  const updates=[],source={tiles:[],setTiles(urls){this.tiles=urls;updates.push(urls);}};
  globalThis.window=new EventTarget();
  t.after(()=>{delete globalThis.window;});
  const terrain=carvedTerrain({addProtocol(_name,handler){protocol=handler;}});
  const westX=2**z-1,eastX=0;
  const spans=bridgeSpans([dateLineBridge([236,128],[276,128])]);
  terrain.addSpans(spans);
  const initialUrl=terrain.url();
  source.tiles=[initialUrl];
  window.dispatchEvent(new CustomEvent('terrain-scene',{detail:{getSource:()=>source}}));
  t.mock.timers.enable({apis:['setTimeout']});
  const surface=(i,j)=>100+(i>230&&i<282&&Math.abs(j-128)<11?8:0);
  const west=tile(surface),east=tile(surface,1);
  t.mock.method(globalThis,'fetch',async url=>{
    const tx=Number(url.split('/').at(-2));
    assert.ok(tx===westX||tx===eastX);
    const right=tx===eastX;
    if(right){
      requests++;
      if(!available)return requests===1?new Response(null,{status:503}):new Response(east.data,{headers:{'X-Terrain-Stopgap':'1'}});
    }
    return new Response(right?east.data:west.data,{headers:{'X-Terrain-Mended':'1'}});
  });
  // Canvas stand-ins pass decoded RGBA straight through the real protocol.
  t.after(()=>{delete globalThis.OffscreenCanvas;delete globalThis.createImageBitmap;});
  globalThis.createImageBitmap=async source=>source instanceof Blob?{data:new Uint8ClampedArray(await source.arrayBuffer())}:source;
  globalThis.OffscreenCanvas=class {
    getContext(){return {clearRect(){},drawImage(image){this.image=image;},getImageData(){return this.image;}};}
  };
  const render=async tx=>(await protocol({url:'rcdem://'+z+'/'+tx+'/'+y},new AbortController())).data.data;
  assert.deepEqual(await render(westX),west.data);
  t.mock.timers.tick(999);
  assert.deepEqual(await render(westX),west.data);assert.equal(requests,1);
  t.mock.timers.tick(1);
  assert.deepEqual(await render(westX),west.data);assert.equal(requests,2);
  available=true;
  assert.deepEqual(await render(eastX),east.data);
  assert.equal(updates.length,0);
  t.mock.timers.tick(2000);
  await render(westX);
  assert.deepEqual(updates,[[terrain.url()]]);
  assert.notEqual(updates[0][0],initialUrl);
  const [a,b]=await Promise.all([render(westX),render(eastX)]);
  assert.equal(height(a,255,128),100);
  assert.equal(height(b,0,128),100);
  // A subsequently joined, overlong feature replaces the old clipped bridge.
  const centre=spans[0].line.at(-1);
  assert.equal(terrain.ground(...centre),terrain.ground(centre[0]-360,centre[1]));
  assert.ok(Number.isFinite(terrain.ground(...centre)));
  const longer=bridgeSpans([dateLineBridge([100,128],[405,128])]);
  assert.ok(terrain.addSpans(longer));
  assert.equal(terrain.addSpans(spans),false);
  assert.deepEqual(await render(westX),west.data);
});

test('dependency bodies occupy at most two slots and a visible request promotes a queued tile',async t=>{
  const {sharedTile}=await import('../public/carve.js');
  const bodies=new Map(),started=[];
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    started.push([url,options.priority]);
    return new Response(new ReadableStream({start(controller){bodies.set(url,controller);}}));
  });
  const dependencies=['a','b','c','d'].map(url=>sharedTile(url,undefined,undefined,true));
  await Promise.all(dependencies.slice(0,2).map(job=>job.sent));
  const visible=sharedTile('visible'),promoted=sharedTile('d');
  await Promise.all([visible.sent,promoted.sent]);
  assert.deepEqual(started,[['a','low'],['b','low'],['visible','auto'],['d','auto']]);
  bodies.get('b').close();
  await dependencies[2].sent;
  assert.deepEqual(started.at(-1),['c','low']);
  for(const [url,controller] of bodies)if(url!=='b')controller.close();
  await Promise.all([...dependencies,visible,promoted].map(job=>job.done));
});
