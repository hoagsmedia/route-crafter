import {test} from 'node:test';
import assert from 'node:assert/strict';
import {structures,structureLayers,railPostImage} from '../public/structures3d.js';
// A 200 m bridge over a 30 m deep valley: ground 100 m at both ends, 70 m in the middle.
const line=[[-117,32.9],[-116.998,32.9]],ground=([lng])=>{const t=(lng+117)/.002;return 100-30*Math.sin(Math.PI*Math.min(1,Math.max(0,t)));};
test('a bridge becomes a level deck spanning the valley, high above the ground in the middle',()=>{
  const {features}=structures([{properties:{is_bridge:true,kind:'major_road'},geometry:{type:'LineString',coordinates:line}}],ground);
  assert.ok(features.length>10);const tops=features.filter(f=>f.properties.part==='deck').map(f=>f.properties.top);
  assert.ok(Math.max(...tops)>28&&Math.max(...tops)<33,String(Math.max(...tops)));// ~30 m clearance plus the deck
  assert.ok(Math.min(...tops)<5);// near ground level at the ends (the first piece is centred 6 m in)
  for(const f of features.filter(f=>f.properties.part==='deck'))assert.ok(f.properties.top-f.properties.base<=1.3);
  assert.ok(features.some(f=>f.properties.part==='pier')&&features.some(f=>f.properties.part==='wall'));
});
test('a tunnel gets a dark mouth (and its shade) at each end and no deck; plain roads get nothing',()=>{
  assert.deepEqual(structures([{properties:{is_tunnel:true,kind:'highway'},geometry:{type:'LineString',coordinates:line}}],ground).features.map(f=>f.properties.part),['mouth-shade','mouth','mouth-shade','mouth']);
  assert.equal(structures([{properties:{kind:'highway'},geometry:{type:'LineString',coordinates:line}}],ground).features.length,0);
});
import {carve} from '../public/carve.js';
import {roadLayers} from '../public/structures3d.js';
// A 1 m elevation tile with the lidar "bulge": flat ground at 100 m, 108 m in a band under a 60 m east–west bridge.
test('carving lowers the bulge under a bridge to the ground beside it, keeping the bridge ends',()=>{
  const z=17,n=2**z,lng=-117.05,lat=32.95,x=Math.floor((lng+180)/360*n),R=Math.PI/180,yf=(1-Math.log(Math.tan(Math.PI/4+lat*R/2))/Math.PI)/2*n,y=Math.floor(yf);
  const lngOf=px=>(x*256+px)/(256*n)*360-180,latOf=py=>Math.atan(Math.sinh(Math.PI*(1-2*(y*256+py)/(256*n))))/R;
  const c0=[lngOf(98),latOf(128)],c1=[lngOf(158),latOf(128)],data=new Uint8ClampedArray(256*256*4);
  const put=(j,h)=>{const v=h+32768;data[j*4]=Math.floor(v/256);data[j*4+1]=Math.floor(v)%256;data[j*4+2]=0;data[j*4+3]=255;};
  const get=(px,py)=>{const j=py*256+px;return data[j*4]*256+data[j*4+1]+data[j*4+2]/256-32768;};
  for(let py=0;py<256;py++)for(let px=0;px<256;px++)put(py*256+px,Math.abs(py-128)<=16&&px>=90&&px<=166?108:100);
  assert.equal(carve(data,z,x,y,[{line:[c0,c1],half:6}]),true);
  assert.ok(Math.abs(get(128,128)-100)<.1,String(get(128,128)));// the middle: down to the ground beside it
  assert.ok(Math.abs(get(92,128)-108)<.1);// past the ends: the embankment stays
  // The measured 8 m fill rejoins the bank at an embankment angle of 35–45 degrees.
  const run=(latOf(138)-latOf(139))*110540;
  for(let py=135;py<=142;py++){
    const grade=(get(128,py)-get(128,py-1))/run;
    assert.ok(grade>=Math.tan(35*R)&&grade<=1,String(grade));
  }
  assert.equal(get(128,133),100);
  assert.equal(get(128,144),108);
  assert.equal(carve(data,10,x>>7,y>>7,[{line:[c0,c1],half:6}]),false);// coarse tiles are left alone
});
test('a route along a bridge is drawn on its deck; one passing under it is not',()=>{
  const along={coords:[[-117.0005,32.9],[-116.9985,32.9]],color:'#f00'},under={coords:[[-116.999,32.899],[-116.999,32.901]],color:'#0f0'};
  const {features}=structures([{properties:{is_bridge:true,kind:'major_road'},geometry:{type:'LineString',coordinates:line}}],ground,{paths:[along,under]});
  const strips=features.filter(f=>f.properties.part==='path');assert.ok(strips.length>10);assert.ok(strips.every(f=>f.properties.color==='#f00'));
});
test('close-up roads: basemap road lines stop at zoom 15 (bridges at 13.5) and asphalt layers take over',()=>{
  const out=roadLayers([{id:'roads_highway',type:'line'},{id:'roads_bridges_major',type:'line'},{id:'roads_rail',type:'line'},{id:'places',type:'symbol'}],{dark:true,lat:33});
  assert.equal(out.find(l=>l.id==='roads_highway').maxzoom,15);assert.equal(out.find(l=>l.id==='roads_bridges_major').maxzoom,13.5);
  assert.equal(out.find(l=>l.id==='roads_rail').maxzoom,undefined);
  const ids=out.map(l=>l.id),close=out.filter(l=>l.id.startsWith('roads-3d'));
  assert.equal(ids[3],'roads-3d-edge-dirt');assert.ok(ids.indexOf('roads-3d-edge-highway')<ids.indexOf('roads-3d-dirt'));// every edge under every surface
  assert.ok(ids.includes('roads-3d-centre')&&ids.includes('roads-3d-lanes-left-major-oneway')&&!ids.some(i=>/lanes-two/.test(i))&&ids.indexOf('roads-3d-centre')<ids.indexOf('places'));
  // No painted road on a bridge or in a tunnel: the raised deck takes over where the bridge starts.
  for(const l of close.filter(l=>l.layout))assert.equal(l.layout['line-cap'],'butt',l.id);// and it ends square there, not half a road's width further on
  for(const l of close){const f=JSON.stringify(l.filter);assert.ok(f.includes('["!",["has","is_bridge"]]')&&f.includes('["!",["has","is_tunnel"]]'),l.id);}
  // Widths and offsets depend on zoom alone. One that also read the road's properties would be worked out at the map
  // tile's zoom, and tilted views drew such roads several times too wide (over the decks and into the cuts).
  for(const l of close)for(const k of ['line-width','line-offset'])if(l.paint[k])assert.ok(!JSON.stringify(l.paint[k]).includes('"get"')&&!JSON.stringify(l.paint[k]).includes('"has"'),l.id+' '+k);
  // Real widths: a 7 m main road is 7 m of screen at any zoom (512 px tiles).
  const w=out.find(l=>l.id==='roads-3d-major').paint['line-width'],px=z=>7*512*2**z/(40075016.7*Math.cos(33*Math.PI/180));
  assert.ok(Math.abs(w[4]-px(15))<1e-9&&Math.abs(w[6]-px(22))<1e-6);
});
test('a bridge repeated by several map tiles is drawn once; a twin carriageway beside it is kept',()=>{
  const f=(coords)=>({properties:{is_bridge:true,kind:'major_road'},geometry:{type:'LineString',coordinates:coords}});
  const one=structures([f(line)],ground).features.length;
  const twin=[[-117,32.9002],[-116.998,32.9002]];// 22 m north
  const all=structures([f(line),f([[-117.00001,32.90001],[-116.99801,32.90001]]),f([[-116.9995,32.9],[-116.9985,32.9]]),f(twin)],ground).features.length;
  assert.equal(all,2*one);
});
test('a short overpass is one level slab with a wall each side, flush with the road at its ends',()=>{
  const short=[[-117,32.9],[-116.9997,32.9]],dip=([lng])=>{const t=(lng+117)/.0003;return t>.2&&t<.8?90:100;};
  const parts=structures([{properties:{is_bridge:true,kind:'major_road'},geometry:{type:'LineString',coordinates:short}}],dip).features;
  const counts=Object.fromEntries(Object.entries(Object.groupBy(parts,f=>f.properties.part)).map(([part,fs])=>[part,fs.length]));
  assert.deepEqual(counts,{deck:2,wall:4,rail:4,mark:2,shadow:1});// slab, two outside edges, a two-lane road's centre stripe and its anchor plug
  assert.ok(Math.abs(parts[0].properties.top-.06)<.01,String(parts[0].properties.top));// stood on the embankment near its start: a hair above the road there
});
test('a one-way carriageway deck gets two dashed lane lines, each one shape with its gaps cut out',()=>{
  const short=[[-117,32.9],[-116.9996,32.9]];
  const marks=structures([{properties:{is_bridge:true,kind:'major_road',oneway:'yes'},geometry:{type:'LineString',coordinates:short}}],()=>100).features.filter(f=>f.properties.part==='mark');
  assert.equal(marks.length,4);for(const m of marks.filter((_,i)=>i%2===0)){assert.equal(m.properties.colour,'lane');assert.ok(m.geometry.coordinates.length>3);}
});
import {distinctStructures} from '../public/structures3d.js';
import {carvedTerrain} from '../public/carve.js';
const road=(coords,props={})=>({properties:{is_bridge:true,kind:'highway',oneway:'yes',...props},geometry:{type:'LineString',coordinates:coords}});
test('review fixes: a bridge cut at a tile edge is joined; twin carriageways 9 m apart and a footbridge beside a road stay',()=>{
  const joined=distinctStructures([road([[-117,32.9],[-116.9993,32.9]]),road([[-116.9995,32.9],[-116.9989,32.9]])]);
  assert.equal(joined.length,1);assert.ok(Math.abs(joined[0].total-103)<3,String(joined[0].total));
  assert.equal(distinctStructures([road([[-117,32.9],[-116.999,32.9]]),road([[-117,32.90008],[-116.999,32.90008]])]).length,2);
  assert.equal(distinctStructures([road([[-117,32.9],[-116.999,32.9]],{kind:'major_road',oneway:undefined}),road([[-117,32.90005],[-116.999,32.90005]],{kind:'path',oneway:undefined})]).length,2);
});
test('review fixes: a bridge along a hillside is not cut down to the ground downhill of it',()=>{
  const z=17,n=2**z,lng=-117.05,lat=32.95,x=Math.floor((lng+180)/360*n),R=Math.PI/180,y=Math.floor((1-Math.log(Math.tan(Math.PI/4+lat*R/2))/Math.PI)/2*n);
  const lngOf=px=>(x*256+px)/(256*n)*360-180,latOf=py=>Math.atan(Math.sinh(Math.PI*(1-2*(y*256+py)/(256*n))))/R,data=new Uint8ClampedArray(256*256*4);
  for(let py=0;py<256;py++)for(let px=0;px<256;px++){const v=100+(128-py)*.5+32768,j=py*256+px;data[j*4]=Math.floor(v/256);data[j*4+1]=Math.floor(v)%256;data[j*4+3]=255;}// a slope rising north
  assert.equal(carve(data,z,x,y,[{line:[[lngOf(98),latOf(128)],[lngOf(158),latOf(128)]],half:2}]),false);
});
test('review fixes: the same bridge from another tile is not new, and bridges in view are never forgotten',()=>{
  const fake={addProtocol(){}},t=carvedTerrain(fake),span=(key,coords,total=100)=>({key,line:coords,half:8,total});
  assert.equal(t.addSpans([span('a',[[-117,32.9],[-116.9989,32.9]])]),true);
  assert.equal(t.addSpans([span('b',[[-117.00001,32.90001],[-116.99891,32.90001]],99)]),false);
  const many=Array.from({length:450},(_,i)=>span('m'+i,[[-110+i*.01,40],[-110+i*.01+.001,40]]));
  t.addSpans(many);assert.equal(t.addSpans(many),false);
});
// Twin carriageways whose bridges are staggered: the second starts 20 m further along than the first.
test('the cut under one bridge never reaches the ground that carries a neighbouring road up to its own bridge',()=>{
  const z=17,n=2**z,lng=-117.05,lat=32.95,x=Math.floor((lng+180)/360*n),R=Math.PI/180,y=Math.floor((1-Math.log(Math.tan(Math.PI/4+lat*R/2))/Math.PI)/2*n);
  const lngOf=px=>(x*256+px)/(256*n)*360-180,latOf=py=>Math.atan(Math.sinh(Math.PI*(1-2*(y*256+py)/(256*n))))/R,data=new Uint8ClampedArray(256*256*4);
  const put=(j,h)=>{const v=h+32768;data[j*4]=Math.floor(v/256);data[j*4+1]=Math.floor(v)%256;data[j*4+2]=0;data[j*4+3]=255;};
  const get=(px,py)=>{const j=py*256+px;return data[j*4]*256+data[j*4+1]+data[j*4+2]/256-32768;};
  for(let py=0;py<256;py++)for(let px=0;px<256;px++)put(py*256+px,Math.abs(py-126)<=18?108:100);
  const first={line:[[lngOf(98),latOf(120)],[lngOf(158),latOf(120)]],half:6},second={line:[[lngOf(118),latOf(132)],[lngOf(178),latOf(132)]],half:6};
  assert.equal(carve(data,z,x,y,[first,second]),true);
  assert.ok(Math.abs(get(112,132)-108)<.1,String(get(112,132)));// the second road, 6 m before its bridge: beside the first bridge's cut, left alone
  assert.ok(Math.abs(get(120,132)-108)<.1,String(get(120,132)));// and under the start of its deck
  assert.ok(Math.abs(get(164,120)-108)<.1,String(get(164,120)));// the first road past its bridge, beside the second's cut
  assert.ok(get(138,120)<100.5&&get(138,132)<100.5&&get(138,126)<100.5);// both are still cut through in the middle, and between them
});
test('a short deck stands a hair above the seated road at its ends, and its lane lines lie on top of it',()=>{
  // The ground as carve.js leaves it: level where the deck rests (see the seating test), whatever it does elsewhere.
  const short=[[-117,32.9],[-116.9997,32.9]],k=111320*Math.cos(32.9*Math.PI/180),seated=([lng])=>{const m=(lng+117)*k;return m<8?100:m>20?100:92;};
  const parts=structures([{properties:{is_bridge:true,kind:'major_road',oneway:'yes'},geometry:{type:'LineString',coordinates:short}}],seated).features;
  const stood=f=>{const p=f.geometry.coordinates.flatMap(r=>r.slice(0,-1));return seated([p.reduce((t,c)=>t+c[0],0)/p.length]);},top=f=>stood(f)+f.properties.top;
  const deck=parts.find(f=>f.properties.part==='deck');
  assert.ok(Math.abs(top(deck)-100.06)<.005,String(top(deck)));// 6 cm above the road: no step to see where the road meets it
  for(const m of parts.filter(f=>f.properties.part==='mark'))assert.ok(stood(m)+m.properties.base>=top(deck)&&top(m)<top(deck)+.1,String(top(m)));
});
import {deckLevel,seatWeight} from '../public/carve.js';
test('the road is seated to a short deck: level at the deck\'s height where the deck rests, eased back along the road',()=>{
  const z=17,n=2**z,lng=-117.05,lat=32.95,x=Math.floor((lng+180)/360*n),R=Math.PI/180,y=Math.floor((1-Math.log(Math.tan(Math.PI/4+lat*R/2))/Math.PI)/2*n);
  const lngOf=px=>(x*256+px+.5)/(256*n)*360-180,latOf=py=>Math.atan(Math.sinh(Math.PI*(1-2*(y*256+py+.5)/(256*n))))/R,data=new Uint8ClampedArray(256*256*4);
  const put=(j,h)=>{const v=h+32768;data[j*4]=Math.floor(v/256);data[j*4+1]=Math.floor(v)%256;data[j*4+2]=Math.floor((v%1)*256);data[j*4+3]=255;};
  const get=(px,py)=>{const j=py*256+px;return data[j*4]*256+data[j*4+1]+data[j*4+2]/256-32768;};
  // A road climbing 2% eastwards and tilted 4% across (higher to the north), on a bank 24 m wide above ground at 90 m.
  const road=(px,py)=>100+(px-128)*.02+(128-py)*.04;
  for(let py=0;py<256;py++)for(let px=0;px<256;px++)put(py*256+px,Math.abs(py-128)<=12?road(px,py):90);
  const line=[[lngOf(113),latOf(128)],[lngOf(143),latOf(128)]];// a 30 m bridge, its middle at the middle of the tile
  assert.equal(carve(data,z,x,y,[{line,half:6}]),true);
  const level=deckLevel(line,30,([lo])=>100+((lo-lngOf(128))/(lngOf(129)-lngOf(128)))*.02);assert.ok(Math.abs(level-100)<.02,String(level));// the middle of the climb
  // Dead level across the deck's whole width and its run onto the road, at both ends: the tilt and the climb are gone.
  for(const px of [111,113,116,140,143,145])for(const py of [122,125,128,131,134])assert.ok(Math.abs(get(px,py)-100)<.03,`${px},${py}: ${get(px,py)}`);
  // Beyond that the road eases back to its own grade: part way at 7 m out, untouched 20 m out and off to the side.
  const mid=get(103,128);assert.ok(mid>road(103,128)+.05&&mid<99.98,String(mid));
  assert.ok(Math.abs(get(90,128)-road(90,128))<.01&&Math.abs(get(166,128)-road(166,128))<.01&&Math.abs(get(113,139)-road(113,139))<.01);
  assert.ok(get(128,128)<91);// and the opening under the bridge is still cut through
  assert.equal(seatWeight(-2,0,30,6),1);assert.equal(seatWeight(-40,0,30,6),0);assert.equal(seatWeight(10,12,30,6),0);
});
import {roadEnds,roadEndLayers,underBridges,splitAtGrid} from '../public/structures3d.js';
test('the ground beside a bridge at a tile edge is read from the next tile, and the road under it runs through at its own grade',()=>{
  const z=17,n=2**z,lng=-117.05,lat=32.95,x=Math.floor((lng+180)/360*n),R=Math.PI/180,y=Math.floor((1-Math.log(Math.tan(Math.PI/4+lat*R/2))/Math.PI)/2*n);
  const lngOf=px=>(x*256+px)/(256*n)*360-180,latOf=py=>Math.atan(Math.sinh(Math.PI*(1-2*(y*256+py)/(256*n))))/R,data=new Uint8ClampedArray(256*256*4);
  const put=(j,h)=>{const v=h+32768;data[j*4]=Math.floor(v/256);data[j*4+1]=Math.floor(v)%256;data[j*4+2]=Math.floor((v%1)*256);data[j*4+3]=255;};
  const get=(px,py)=>{const j=py*256+px;return data[j*4]*256+data[j*4+1]+data[j*4+2]/256-32768;};
  // A bank at 108 m along the tile's top edge (rows 0–9), a 60 m bridge on it at row 3. South of it the ground is at
  // 100 m; to the north, in the next tile, 96 m: the road under the bridge drops 4 m from one side to the other.
  const fill=()=>{for(let py=0;py<256;py++)for(let px=0;px<256;px++)put(py*256+px,py<10?108:100);};
  const span=[{line:[[lngOf(98),latOf(3)],[lngOf(158),latOf(3)]],half:6}],north=new Float32Array(256*256).fill(96);
  fill();carve(data,z,x,y,span);const alone=get(128,3);
  assert.equal(alone,108);// the missing north side disables the whole cut
  fill();carve(data,z,x,y,span,(dx,dy)=>dx===0&&dy===-1?north:undefined);
  assert.ok(get(128,3)<100&&get(128,3)>96,String(get(128,3)));// between the two sides' ground
  assert.ok(get(128,8)>get(128,1)+.5);// sloping down to the north, the way the ground goes
  assert.ok(Math.abs(get(110,3)-get(128,3))<.2&&Math.abs(get(146,3)-get(128,3))<.2);// a flat floor nearly the bridge's length: steep end walls
  assert.ok(Math.abs(get(100,3)-108)<.1);// and the ends stay on the bank
});
test('dirt roads: service roads and tracks get an earth-coloured surface with no lines',()=>{
  const out=roadLayers([{id:'places',type:'symbol'}],{dark:false,lat:33}),dirt=out.find(l=>l.id==='roads-3d-dirt'),f=JSON.stringify(dirt.filter);
  assert.ok(f.includes('"service"')&&f.includes('"track"'));assert.notEqual(dirt.paint['line-color'],out.find(l=>l.id==='roads-3d-minor').paint['line-color']);
  assert.ok(dirt.paint['line-width'][4]<out.find(l=>l.id==='roads-3d-minor').paint['line-width'][4]);// narrower
  for(const l of out.filter(l=>/lanes|centre/.test(l.id)))assert.ok(!JSON.stringify(l.filter).includes('"track"')&&!/dirt/.test(l.id));
});
test('road ends are rounded with discs, except where a road meets a bridge',()=>{
  const road=(coords,p)=>({properties:{kind:'minor_road',...p},geometry:{type:'LineString',coordinates:coords}});
  const fc=roadEnds([road([[-117,32.9],[-116.999,32.9]],{kind_detail:'residential'}),road([[-116.999,32.9],[-116.9987,32.9]],{kind_detail:'residential',is_bridge:true}),
    road([[-117,32.9],[-117,32.901]],{kind_detail:'service'}),road([[-117.001,32.9],[-117,32.9]],{kind:'path',kind_detail:'footway'})]);
  // The residential road: a disc pair (edge + surface) at its west end only (its east end meets the bridge). The dirt road: both ends. The footpath: none.
  const at=f=>{const r=f.geometry.coordinates[0].slice(0,-1);return r.reduce((t,c)=>[t[0]+c[0]/r.length,t[1]+c[1]/r.length],[0,0]).map(v=>v.toFixed(4)).join();};
  // Its west end is where the dirt service road starts: a paved apron there, not a disc pair.
  assert.deepEqual(fc.features.map(f=>`${f.properties.kind}${f.properties.edge?' edge':''}${f.properties.apron?' apron':''} ${at(f)}`).sort(),
    ['dirt -117.0000,32.9000','dirt -117.0000,32.9010','dirt edge -117.0000,32.9000','dirt edge -117.0000,32.9010','minor apron -117.0000,32.9000']);
  const [edge,top]=roadEndLayers(true);assert.equal(edge.type,'fill');assert.equal(roadEndLayers.before,'roads-3d-dirt');assert.ok(edge.id!==top.id);
});
test('a recorded track that crossed just outside a bridge end is drawn through the opening; one along the road is left alone',()=>{
  const [bridge]=distinctStructures([{properties:{is_bridge:true,kind:'major_road'},geometry:{type:'LineString',coordinates:[[-117,32.9],[-116.9997,32.9]]}}]);// 28 m, east–west
  const k=111320*Math.cos(32.9*Math.PI/180),east=m=>-117+m/k;
  const drifted=[[east(-4),32.8995],[east(-4),32.9005]],moved=underBridges(drifted,[bridge]);// crossing 4 m west of the bridge's west end
  const onRoad=moved.filter(c=>Math.abs(c[1]-32.9)*110540<4);assert.ok(onRoad.length>1);
  for(const c of onRoad)assert.ok((c[0]+117)*k>7&&(c[0]+117)*k<21,String((c[0]+117)*k));// now under the deck, clear of the end walls
  assert.deepEqual(moved[0],drifted[0]);assert.deepEqual(moved.at(-1),drifted[1]);// its far ends are where they were
  const through=[[east(14),32.8995],[east(14),32.9005]];assert.deepEqual(underBridges(through,[bridge]).filter((c,i,a)=>!i||i===a.length-1),through);
  assert.ok(underBridges(through,[bridge]).every(c=>Math.abs((c[0]+117)*k-14)<.01));// already through the middle: untouched
  const along=[[east(-30),32.9],[east(60),32.9]];assert.ok(underBridges(along,[bridge]).every(c=>Math.abs(c[1]-32.9)<1e-9));// walked over the bridge
});
test('a deck lying across the edge of two elevation tiles is cut there, each part stood at its own end of the bridge',()=>{
  const G=2**17,edge=Math.floor((-117+180)/360*G)+1,lng=edge/G*360-180,k=111320*Math.cos(32.9*Math.PI/180);// a tile edge (a line of longitude)
  const ring=[[lng-10/k,32.9],[lng+10/k,32.9],[lng+10/k,32.9001],[lng-10/k,32.9001],[lng-10/k,32.9]],parts=splitAtGrid([ring],.05);
  assert.equal(parts.length,2);
  for(const [outer] of parts)assert.ok(outer.every(c=>c[0]<lng-.04/k)||outer.every(c=>c[0]>lng+.04/k));// neither touches the edge
  assert.equal(splitAtGrid([[[lng+1/k,32.9],[lng+9/k,32.9],[lng+9/k,32.9001],[lng+1/k,32.9]]]).length,1);
  const line=[[lng-14/k,32.9],[lng+14/k,32.9]],f=structures([{properties:{is_bridge:true,kind:'major_road'},geometry:{type:'LineString',coordinates:line}}],()=>100).features.filter(f=>f.properties.part==='deck');
  assert.equal(f.length,4);// two parts, each with its plug
  for(const d of f)assert.ok(Math.abs(d.properties.top-.06)<.01);
});

// The two OSM lines from the saved Scripps Poway Parkway tile. The northern
// one heads west; both the slight stagger and the elevation-tile seam matter.
const scripps=[
  [[-117.00338870286942,32.94664061337819],[-117.00362741947174,32.94651231487762]],
  [[-117.00354963541031,32.946411026456175],[-117.00332701206207,32.94652581999172]]
];
const parkway={kind:'major_road',oneway:'yes',name:'Scripps Poway Parkway'};
const twin={properties:{...parkway,is_bridge:true},geometry:{type:'MultiLineString',coordinates:scripps}};
const partOf=(fs,part)=>fs.filter(f=>f.properties.part===part);
function roadFrame([a,b]){
  const k=111320*Math.cos(a[1]*Math.PI/180),dx=(b[0]-a[0])*k,dy=(b[1]-a[1])*110540,d=Math.hypot(dx,dy);
  return {d,at:(s,off=0)=>[a[0]+(s*dx-off*dy)/d/k,a[1]+(s*dy+off*dx)/d/110540],
    xy:([x,y])=>[((x-a[0])*k*dx+(y-a[1])*110540*dy)/d,(-(x-a[0])*k*dy+(y-a[1])*110540*dx)/d]};
}
function insidePolygon(p,f){
  const contains=ring=>ring.slice(1).reduce((hit,b,i)=>{
    const a=ring[i];
    return (a[1]>p[1])!==(b[1]>p[1])&&p[0]<a[0]+(b[0]-a[0])*(p[1]-a[1])/(b[1]-a[1])?!hit:hit;
  },false);
  const [outer,...holes]=f.geometry.coordinates;
  return contains(outer)&&!holes.some(contains);
}
test('Scripps twins share a level median across the tile seam, with arrows facing opposite ways and only two outer railings',()=>{
  const frame=roadFrame(scripps[0]),ground=p=>{
    const [s,y]=frame.xy(p);
    return (s>7&&s<18?100:106)+y*.025;
  };
  const fs=structures([twin,twin],ground).features;
  const median=partOf(fs,'median'),decks=partOf(fs,'deck'),inlays=partOf(fs,'inlay');
  const top=f=>{
    const points=f.geometry.coordinates.flatMap(r=>r.slice(0,-1));
    const centre=[0,1].map(i=>points.reduce((sum,p)=>sum+p[i],0)/points.length);
    return ground(centre)+f.properties.top;
  };
  assert.ok(median.length>=2&&decks.length>=4);
  for(const slab of decks)assert.ok(Math.abs(top(slab)-top(decks[0]))<.001);
  for(const m of median){
    assert.ok(Math.abs(top(m)-top(decks[0])-.11)<.001);
    for(const p of m.geometry.coordinates[0])assert.ok(frame.xy(p)[1]>5&&frame.xy(p)[1]<9);
  }
  const rails=partOf(fs,'rail');
  assert.ok(rails.some(f=>frame.xy(f.geometry.coordinates[0][0])[1]<0));
  assert.ok(rails.some(f=>frame.xy(f.geometry.coordinates[0][0])[1]>14));
  for(const rail of rails){
    assert.ok(rail.geometry.coordinates[0].every(p=>{const [,y]=frame.xy(p);return y< -5||y>18;}));
    assert.ok(Math.abs(top(rail)-top(decks[0])-.95)<.001);
    assert.ok(rail.properties.base>0&&rail.properties.capBase>rail.properties.base);
  }
  for(const span of scripps){
    const {at,d}=roadFrame(span),headWing=at(d/2+.5,.55),tailWing=at(d/2-.8,.55);
    assert.ok(inlays.some(f=>insidePolygon(headWing,f)));
    assert.ok(!decks.some(f=>insidePolygon(headWing,f))&&decks.some(f=>insidePolygon(tailWing,f)));
  }
  assert.equal(partOf(fs,'shadow').length,2);
  assert.ok(fs.length<60,'both decks, including tile splits and anchor plugs');
});

test('the raised median meets draped approaches at both ends and follows connected, parallel one-way roads',()=>{
  // Parallel roads on each side for 40 m, split at 12 m (a tile copy or way
  // boundary). At 40 m one approach veers off; the other ends.
  const frame=roadFrame(scripps[0]),at=frame.at;
  const deck=[road([at(0),at(30)],{...parkway,layer:1}),road([at(30,14),at(0,14)],{...parkway,layer:1})];
  const surface=(coords,p={})=>({properties:{...parkway,...p},geometry:{type:'LineString',coordinates:coords}});
  const roads=[
    surface([at(-40),at(-12)]),surface([at(-12),at(0)]),surface([at(0,14),at(-12,14),at(-40,14)]),
    surface([at(30),at(42)]),surface([at(42),at(70),at(95,-20)]),surface([at(95,14),at(42,14),at(30,14)]),
    surface([at(30),at(30,100)]),surface([at(-12),at(0)]),surface([at(-90,14),at(-40,14)],{is_tunnel:true})];
  const fs=structures(deck,()=>106,{roads}).features,approaches=partOf(fs,'approach-median'),median=partOf(fs,'median');
  assert.equal(approaches.length,2);
  const covered=(p,parts)=>parts.some(f=>insidePolygon(p,f));
  for(const s of [-35,-11,-3.2,33.2,43,68])assert.ok(covered(at(s,7),approaches),'approach station '+s);
  for(const s of [-2.8,15,32.8])assert.ok(covered(at(s,7),median),'deck station '+s);
  for(const s of [-43,0,15,30,85])assert.ok(!covered(at(s,7),approaches),'no surface median at '+s);
  assert.ok(!covered(at(-10,0),approaches)&&!covered(at(50,14),approaches));
  assert.equal(partOf(structures(deck,()=>106,{roads:[roads[0],roads[1]]}).features,'approach-median').length,0);
});

test('separate roads, forks, and bridges at different levels keep their inner railings',()=>{
  const {at,xy}=roadFrame(scripps[0]),a=road([at(0),at(28)],parkway);
  for(const [other,ground] of [
    [road([at(0,14),at(28,14)],parkway),()=>100],
    [road([at(28,24),at(0,14)],parkway),()=>100],
    [road([at(28,14),at(0,14)],{...parkway,name:'Frontage Road'}),()=>100],
    [road([at(28,14),at(0,14)],{...parkway,oneway:undefined}),()=>100],
    [road([at(28,14),at(0,14)],parkway),p=>xy(p)[1]>7?104:100]
  ]){
    const fs=structures([a,other],ground).features;
    assert.equal(partOf(fs,'median').length,0);
    assert.ok(partOf(fs,'rail').some(f=>xy(f.geometry.coordinates[0][0])[1]>5&&xy(f.geometry.coordinates[0][0])[1]<8));
  }
  const flat=structures([a],()=>100).features;
  assert.equal(partOf(flat,'shadow').length,0);
});

test('the post pattern repeats on anchored faces below solid caps, and the underpass shadow feathers at ground level',()=>{
  for(const dark of [false,true]){
    const image=railPostImage(dark),layers=structureLayers(dark,33),panel=layers.find(l=>l.id==='bridge-rail-posts');
    assert.equal(image.data.length,image.width*image.height*4);
    assert.notDeepEqual(image.data.slice(0,4),image.data.slice(24,28));
    assert.deepEqual(image.data.slice(0,image.width*4),image.data.slice(image.width*4));
    assert.equal(panel.paint['fill-extrusion-pattern'],panel.id);
    assert.deepEqual(panel.paint['fill-extrusion-height'],['get','capBase']);
    for(const layer of layers.filter(l=>l.id.startsWith('bridge-shadow-'))){
      assert.equal(layer.type,'line');
      assert.ok(layer.paint['line-blur'][4]>0&&layer.paint['line-opacity']<.3);
    }
  }
});

test('routes and tracks stop inside a tunnel and come out the other end',async()=>{
  const {outsideTunnels}=await import('../public/structures3d.js');
  // A 60 m footway tunnel running north, and a straight route along it from 40 m south to 40 m north.
  const lng=-116.9813,lat0=32.9509,dLat=1/110540,tunnel={line:[[lng,lat0],[lng,lat0+60*dLat]],half:1.5,total:60,props:{is_tunnel:true}};
  const route=[[lng,lat0-40*dLat],[lng,lat0+100*dLat]];
  const pieces=outsideTunnels(route,[tunnel]);
  assert.equal(pieces.length,2);
  const north=c=>(c[1]-lat0)/dLat;
  assert.ok(north(pieces[0].at(-1))<3&&north(pieces[0].at(-1))>-1,'first piece ends at the south mouth');
  assert.ok(north(pieces[1][0])>57&&north(pieces[1][0])<61,'second piece starts at the north mouth');
  // A route on the road above, crossing straight over the middle of the tunnel, is not cut.
  const over=outsideTunnels([[lng-0.001,lat0+30*dLat],[lng+0.001,lat0+30*dLat]],[tunnel]);
  assert.equal(over.length,1);assert.deepEqual([over[0][0],over[0].at(-1)],[[lng-0.001,lat0+30*dLat],[lng+0.001,lat0+30*dLat]]);
});

test('the 3D tile loader mends absurd heights (gaps in a survey) from the ground beside them',async()=>{
  const {mend}=await import('../public/dem.js');const data=new Uint8ClampedArray(256*256*4),set=(i,v)=>{const e=Math.round((v+32768)*256);data[i*4]=e>>16&255;data[i*4+1]=e>>8&255;data[i*4+2]=e&255;data[i*4+3]=255;};
  const get=i=>data[i*4]*256+data[i*4+1]+data[i*4+2]/256-32768;
  for(let i=0;i<65536;i++)set(i,12);assert.equal(mend(data),false);
  set(300,-22000);set(301,-22000);set(5000,12000);set(9000,3096);assert.equal(mend(data,150),true);
  assert.deepEqual([get(300),get(301),get(5000),get(9000)],[12,12,12,12]);
  // A real summit (a steep cone, 60 m pixels) is left alone.
  for(let i=0;i<65536;i++){const x=i%256,y=i>>8;set(i,Math.max(0,2000-100*Math.hypot(x-128,y-128)));}assert.equal(mend(data,60),false);
});

test('where a paved road ends at dirt tracks, the junction is a paved apron, not a disc with an edge ring',async()=>{
  const {roadEnds}=await import('../public/structures3d.js');
  const J=[-117.05,33.0],road=(kind,kind_detail,coords)=>({properties:{kind,kind_detail},geometry:{type:'LineString',coordinates:coords}});
  const paved=road('minor_road','residential',[[-117.05,33.001],J]),track=road('path','track',[[-117.051,33.0],J,[-117.049,32.999]]);
  const parts=roadEnds([paved,track]).features.filter(f=>Math.abs(f.geometry.coordinates[0][0][0]-J[0])<1e-4&&Math.abs(f.geometry.coordinates[0][0][1]-J[1])<1e-4).map(f=>f.properties);
  assert.ok(parts.some(p=>p.apron&&p.kind==='minor'),'an apron at the junction');
  assert.ok(!parts.some(p=>p.kind==='minor'&&!p.apron),'no paved disc or edge ring there');
  // A paved road continuing as a second piece where a driveway joins gets no apron either.
  assert.ok(!roadEnds([paved,road('minor_road','residential',[J,[-117.05,32.999]]),road('minor_road','service',[J,[-117.049,33.0]])]).features.some(f=>f.properties.apron));
  // A paved road ending at another paved road gets no apron.
  assert.ok(!roadEnds([paved,road('minor_road','residential',[[-117.051,33.0],J,[-117.049,32.999]])]).features.some(f=>f.properties.apron));
});
