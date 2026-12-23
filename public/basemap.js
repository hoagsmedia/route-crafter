// Vector basemaps drawn by MapLibre from the server: OpenStreetMap tiles (Protomaps schema, cluster/basemap), plus
// relief and contour lines computed in the browser from the server's elevation tiles (USGS 1 m lidar where surveyed).
//   topo    – topographic map: land cover, roads, dashed trails, contours, soft hillshade, labels.
//   terrain – shaded relief with elevation tints, contours, water, roads and labels.
import {layers,LIGHT,DARK} from '/protomaps/index.js';
import mlcontour from '/contour/index.mjs';
import {cachedContours,noteStandIn} from './contour-cache.js';
import {units} from '/units.js';
import {contourColor,contourThresholds,feetPerMetre} from './contour-style.js';
import {addTerrainContours} from './terrain-contours.js';

const ORIGIN=location.origin;
// A topo palette: warm paper, clear greens for parks and forest, blue water, quiet roads.
const TOPO={...LIGHT,background:'#f3f1ea',earth:'#f3f1ea',park_a:'#e9eedc',park_b:'#e4ebd4',wood_a:'#cfe2bd',wood_b:'#c6dcb2',scrub_a:'#e3ebcf',scrub_b:'#dde6c6',glacier:'#f4f8fb',sand:'#efe6cc',beach:'#f1e7c7',water:'#9fcbe8',hospital:'#f1e4e2',school:'#efe9d9',industrial:'#ebe7e3',military:'#ece4e0',pedestrian:'#eeece6',zoo:'#e2ebd2',aerodrome:'#e8e6ee',runway:'#d8d6de',pier:'#e9e6df',buildings:'#ddd8cf',other:'#ffffff',minor_a:'#ffffff',minor_b:'#ffffff',minor_service:'#ffffff',link:'#ffffff',major:'#fffaf0',highway:'#fde9b4',boundaries:'#a39aaa',
  // Natural land cover (outside towns): forest stays green, open ground goes toward paper and tan.
  landcover:{forest:'#cfe2bd',grassland:'#ebefdc',scrub:'#ecebd5',barren:'#f1ebdd',farmland:'#eef0de',urban_area:'#e7e4df',glacier:'#f6f9fb'}};
// Dark mode: the same map at night-friendly greys, deep greens and blue-black water.
const DARK_TOPO={...DARK,background:'#232825',earth:'#232825',park_a:'#24322a',park_b:'#253429',wood_a:'#233623',wood_b:'#213321',scrub_a:'#29301f',scrub_b:'#2a3121',water:'#2c5677',
  // Roads and labels lifted well above the land so they read at a glance.
  other:'#4d524f',minor_service:'#4d524f',minor_a:'#5d625f',minor_b:'#545956',link:'#6a6f6c',major:'#77746c',highway:'#8c8577',bridges_other:'#4d524f',bridges_minor:'#5d625f',bridges_major:'#77746c',bridges_highway:'#8c8577',
  roads_label_minor:'#b9bfbb',roads_label_major:'#d2d6d3',subplace_label:'#c3c9c5',city_label:'#e3e7e4',address_label:'#a9afab',ocean_label:'#9ec4e0',buildings:'#2e3330',
  landcover:{forest:'#233623',grassland:'#29301f',scrub:'#2a3121',barren:'#2f2e27',farmland:'#2a3022',urban_area:'#2b2f2c',glacier:'#3a4148'}};
const TRAIL_KINDS=['path','footway','bridleway','track','steps','cycleway'];

let contours=null,dem=null;
// One terrain source per page: contour lines are traced from the terrain tiles in a web worker. The units (feet or
// metres) are part of the tile URL, so a units change only needs the style rebuilt (app.js does on unitschange).
function demSource(gl){
  if(!dem){dem=new mlcontour.DemSource({url:`${ORIGIN}/api/terrain-tile/{z}/{x}/{y}.png?v=2`,encoding:'terrarium',maxzoom:15,worker:true});
    gl.addProtocol(dem.contourProtocolId,cachedContours(dem.contourProtocolV4));
    navigator.serviceWorker?.addEventListener('message',e=>{if(typeof e.data?.standIn==='string')noteStandIn(e.data.standIn);});}
  return dem;
}
// Vector tiles of the contour at whole multiples of `metres` (layer 'freezing'; the temperature layer's freezing line
// filters to the first one). Traced from the same terrain tiles as the map's contours.
export function isolineTiles(gl,metres){
  return demSource(gl).contourProtocolUrl({multiplier:1,thresholds:{1:[metres]},elevationKey:'ele',levelKey:'level',contourLayer:'freezing'});
}
function contourSource(gl){
  const feet=units()!=='metric';
  if(contours?.feet===feet)return contours;
  demSource(gl);
  contours={feet,tiles:dem.contourProtocolUrl({multiplier:feet?feetPerMetre:1,thresholds:contourThresholds(feet),elevationKey:'ele',levelKey:'level',contourLayer:'contours'})};
  return contours;
}

const contourLabel=feet=>['concat',['number-format',['get','ele'],{}],feet?"'":' m'];

// Keep the 3D symbols and the surface lines on the same units, even if units change while the map opens.
export function installSceneContours(scene,gl){
  if(!scene.getSource('contours'))return ()=>{};
  let feet,remove;
  function sync(){
    const source=scene.getSource('contours');
    if(!source)return;
    const spec=contourSource(gl);
    feet=spec.feet;
    if(source.serialize().tiles[0]===spec.tiles)return;
    source.setTiles([spec.tiles]);
    scene.setLayoutProperty('contour-labels','text-field',contourLabel(feet));
  }
  sync();
  // MapLibre populates the terrain cover during its first render after style.load.
  const install=()=>{remove=addTerrainContours(scene,()=>feet);};
  scene.once('render',install);
  scene.on('style.load',sync);
  window.addEventListener('unitschange',sync);
  return ()=>{
    window.removeEventListener('unitschange',sync);
    scene.off('style.load',sync);
    scene.off('render',install);
    remove?.();
  };
}

// Contour, relief and trail layers that both basemaps share.
function contourLayers(color,label,halo='rgba(255,255,255,.85)'){
  return [
    {id:'contours',type:'line',source:'contours','source-layer':'contours',paint:{'line-color':color,'line-opacity':['match',['get','level'],1,.75,.4],'line-width':['match',['get','level'],1,1.1,.6]}},
    {id:'contour-labels',type:'symbol',source:'contours','source-layer':'contours',filter:['>',['get','level'],0],
      layout:{'symbol-placement':'line','text-size':10,'text-field':contourLabel(contours.feet),'text-font':['Noto Sans Regular'],'symbol-spacing':320,'text-max-angle':25},
      paint:{'text-color':label,'text-halo-color':halo,'text-halo-width':1.2}}];
}
// ---- Trails: one layer, every trail drawn once ----
// Where the server's trail service has a region (California today) trails come from its trail layer: OpenStreetMap
// trails and the Forest Service trails merged into them, with any trail mapped twice drawn once (cluster/trails/
// display.py; tiles from /api/trails). Everywhere else the basemap's own OpenStreetMap trails are drawn the same way.
// The basemap never draws a trail as a plain path line as well, so no trail appears twice.
const isTrail=['in',['get','kind_detail'],['literal',TRAIL_KINDS]];
const TRAIL={light:{line:'#8a4b21',track:'#9a6a3c',closed:'#8f8a84',casing:'rgba(255,255,255,.75)',label:'#6b3a17',halo:'rgba(255,255,255,.9)'},
  dark:{line:'#e0a96f',track:'#c9a07a',closed:'#7d7872',casing:'rgba(0,0,0,.6)',label:'#f0c897',halo:'rgba(0,0,0,.75)'}};
const width=(a,b)=>['interpolate',['linear'],['zoom'],11,a,16,b];
let outlineRequest=null;
// The regions whose trail layer is ready (GeoJSON MultiPolygon), fetched once per page.
export function trailOutline(){
  return outlineRequest||=fetch(`${ORIGIN}/api/trails/outline.json`,{credentials:'same-origin',signal:window.firstMap?.pending?AbortSignal.timeout(3000):undefined}).then(r=>r.ok?r.json():null)
    .then(v=>v?.type==='MultiPolygon'&&Array.isArray(v.coordinates)?v:{type:'MultiPolygon',coordinates:[]},()=>{outlineRequest=null;return {type:'MultiPolygon',coordinates:[]};});
}
// The trail layer's own source and lines (also drawn over the satellite maps).
export function trailOverlay({dark=false}={}){
  const c=TRAIL[dark?'dark':'light'],src='rctrails',sl='trails',open=['==',['get','closed'],0];
  const line=['==',['geometry-type'],'LineString'],of=(...f)=>['all',line,...f],parking=['==',['get','kind'],'parking'];
  return {
    sources:{rctrails:{type:'vector',tiles:[`${ORIGIN}/api/trails/{z}/{x}/{y}.mvt`],minzoom:11,maxzoom:14}},
    layers:[
      {id:'rc-trails-casing',type:'line',source:src,'source-layer':sl,minzoom:11,filter:line,layout:{'line-cap':'round','line-join':'round'},paint:{'line-color':c.casing,'line-width':width(2.4,6)}},
      // Paths and footpaths: the classic dashed trail line.
      {id:'rc-trails',type:'line',source:src,'source-layer':sl,minzoom:11,filter:of(open,['==',['get','rough'],0],['!=',['get','kind'],'track']),layout:{'line-join':'round'},paint:{'line-color':c.line,'line-width':width(1.3,3),'line-dasharray':[2.5,1.5]}},
      // Tracks (dirt roads): a solid line, like a road, with no dashes down the middle.
      {id:'rc-trails-track',type:'line',source:src,'source-layer':sl,minzoom:11,filter:of(open,['==',['get','rough'],0],['==',['get','kind'],'track']),layout:{'line-join':'round'},paint:{'line-color':c.track,'line-width':width(1.4,3.2)}},
      // Rough or faint trail (scrambles, routes, informal paths): dots, larger where alpine.
      {id:'rc-trails-rough',type:'line',source:src,'source-layer':sl,minzoom:11,filter:of(open,['>',['get','rough'],0]),layout:{'line-cap':'round','line-join':'round'},paint:{'line-color':c.line,'line-width':['interpolate',['linear'],['zoom'],11,['match',['get','rough'],2,1.9,1.6],16,['match',['get','rough'],2,4.3,3.6]],'line-dasharray':[.1,2]}},
      // Closed to walkers: grey and thin, so it never reads as a way through.
      {id:'rc-trails-closed',type:'line',source:src,'source-layer':sl,minzoom:11,filter:of(['==',['get','closed'],1]),layout:{'line-join':'round'},paint:{'line-color':c.closed,'line-width':width(.8,2),'line-dasharray':[1.5,2]}},
      {id:'rc-trail-labels',type:'symbol',source:src,'source-layer':sl,minzoom:13,filter:of(['any',['has','name'],['has','ref']]),
        layout:{'symbol-placement':'line','text-field':['coalesce',['get','name'],['get','ref']],'text-font':['Noto Sans Italic'],'text-size':['interpolate',['linear'],['zoom'],13,10.5,16,12.5],'symbol-spacing':280,'text-max-angle':30,'text-padding':4},
        paint:{'text-color':['case',['==',['get','closed'],1],c.closed,c.label],'text-halo-color':c.halo,'text-halo-width':1.4}},
      {id:'rc-parking-name',type:'symbol',source:src,'source-layer':sl,minzoom:15,filter:['all',parking,['has','name']],
        layout:{'text-field':['get','name'],'text-font':['Noto Sans Regular'],'text-size':11,'text-anchor':'top','text-offset':[0,1.5]},
        paint:{'text-color':c.label,'text-halo-color':c.halo,'text-halo-width':1.4}},
      // One icon (blue disk, white P; parkingImage) so that lots close together never draw over each other: a symbol
      // collides, a circle does not. Above the names, so the icons are placed first and a name never hides its icon. The same screen size on pitched terrain.
      {id:'rc-parking',type:'symbol',source:src,'source-layer':sl,minzoom:13,filter:parking,
        layout:{'icon-image':'rc-parking','icon-allow-overlap':false,'icon-padding':2,'icon-pitch-alignment':'viewport','icon-rotation-alignment':'viewport'}}]};
}
// The basemap's own trails, drawn only outside the trail layer's regions.
const fallbackTrails=(dark,outline)=>{const outside=outline?.coordinates?.length?['!',['within',outline]]:true,f=['all',isTrail,outside],c=TRAIL[dark?'dark':'light'];
  return [
    {id:'trails-casing',type:'line',source:'protomaps','source-layer':'roads',filter:f,minzoom:12,paint:{'line-color':c.casing,'line-width':['interpolate',['linear'],['zoom'],12,2,16,5]}},
    {id:'trails',type:'line',source:'protomaps','source-layer':'roads',filter:f,minzoom:12,paint:{'line-color':c.line,'line-width':['interpolate',['linear'],['zoom'],12,1,16,2.6],'line-dasharray':[2.5,1.5]}}];};
// Protomaps draws paths (kind "path") as plain road lines, and names them, too. Trails are drawn and named by the layers
// above instead, so those road layers leave them out; other paths (sidewalks, pedestrian streets) stay as they were.
export function legacyFilter(f){
  if(!Array.isArray(f))return f;
  const [op,...a]=f;
  if(op==='all'||op==='any')return [op,...a.map(legacyFilter)];
  if(op==='has')return ['has',a[0]];
  if(op==='!has')return ['!',['has',a[0]]];
  if(op==='in')return ['in',['get',a[0]],['literal',a.slice(1)]];
  if(op==='!in')return ['!',['in',['get',a[0]],['literal',a.slice(1)]]];
  if(op==='=='||op==='!=')return [op,['get',a[0]],a[1]];
  return f;
}
// Legacy filters name the property directly (["in","kind","path"]); expressions start with an expression (["in",["get","kind"],…]).
const isExpression=f=>Array.isArray(f)&&(f[0]==='all'||f[0]==='any'?f.slice(1).every(isExpression):Array.isArray(f[1])||['!','literal','within'].includes(f[0]));
export function withoutTrails(l){
  if(l['source-layer']!=='roads'||(l.type!=='line'&&l.type!=='symbol')||!JSON.stringify(l.filter||'').includes('"path"'))return l;
  const f=l.filter?(isExpression(l.filter)?l.filter:legacyFilter(l.filter)):true;
  return {...l,filter:['all',f,['!',isTrail]]};
}

// Sources and layers for a vector basemap, ready to merge into a MapLibre style. `dem` names an existing raster-dem
// source (the 3D terrain's) used for relief.
export function vectorBasemap(kind,{gl,dem='shade',dark=false,outline=null}){
  const c=contourSource(gl),palette=dark?DARK_TOPO:TOPO,flavor=kind==='terrain'&&!dark?{...TOPO,background:'#ece7da',earth:'#ece7da'}:palette;
  const all=layers('protomaps',flavor,{lang:'en'});
  // Protomaps orders layers fills → roads → labels; relief and contours go between fills and roads.
  const firstRoad=all.findIndex(l=>l.id.startsWith('roads')),fills=all.slice(0,firstRoad),rest=all.slice(firstRoad);
  const labels=rest.filter(l=>l.type==='symbol').map(withoutTrails),lines=rest.filter(l=>l.type!=='symbol').map(withoutTrails),trails=trailOverlay({dark});
  const terrainFills=fills.filter(l=>l.id==='background'||l.id==='earth'||l.id.startsWith('water'));
  const relief=kind==='terrain'?[
      {id:'relief-tint',type:'color-relief',source:dem,paint:{'color-relief-opacity':dark?.22:.8,'color-relief-color':['interpolate',['linear'],['elevation'],-50,'#c6dccb',0,'#d3e3c4',300,'#e7ebc7',800,'#f1e8c2',1500,'#ecd7ad',2200,'#e0c39d',3000,'#d2bba6',3800,'#e8e3de',4500,'#f8f7f5']}},
      {id:'relief-shade',type:'hillshade',source:dem,paint:{'hillshade-exaggeration':.45,'hillshade-shadow-color':dark?'#000000':'#5a4e40','hillshade-highlight-color':dark?'rgba(255,255,255,.1)':'rgba(255,255,255,.35)','hillshade-accent-color':dark?'#000000':'#4b4136'}}]
    :[{id:'relief-shade',type:'hillshade',source:dem,paint:{'hillshade-exaggeration':dark?.3:.32,'hillshade-shadow-color':dark?'#0e100f':'#5c5a52','hillshade-highlight-color':dark?'rgba(255,255,255,.08)':'rgba(255,255,255,0)','hillshade-accent-color':dark?'#0e100f':'#5c5a52'}}];
  const ground=kind==='terrain'?terrainFills:fills,water=l=>l['source-layer']==='water'||l.id.startsWith('water');
  const base=[...ground.filter(l=>!water(l)),...relief,...ground.filter(water)];
  return {
    // How many of the layers are ground: snow lies on these, under the water, contours, roads and names (season.js).
    ground:base.filter(l=>!water(l)).length,
    sources:{protomaps:{type:'vector',tiles:[`${ORIGIN}/api/basemap/{z}/{x}/{y}.mvt`],maxzoom:15,attribution:'<a href="https://openstreetmap.org/copyright">© OpenStreetMap</a> · <a href="https://protomaps.com">Protomaps</a>'},
      contours:{type:'vector',tiles:[c.tiles],maxzoom:16},...trails.sources},
    // Trail lines over the roads; trail names above the other labels.
    layers:[...base,...contourLayers(contourColor(kind,dark),dark?'#c9b394':'#7a5c3a',dark?'rgba(0,0,0,.7)':undefined),...lines,...fallbackTrails(dark,outline),
      ...trails.layers.filter(l=>l.type==='line'),...labels,...trails.layers.filter(l=>l.type!=='line')],
    glyphs:`${ORIGIN}/api/basemap-assets/fonts/{fontstack}/{range}.pbf`,
    sprite:`${ORIGIN}/api/basemap-assets/sprites/v4/${dark?'dark':'light'}`};
}
