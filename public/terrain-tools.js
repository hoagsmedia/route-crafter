import {poiAt} from './poi.js';
import {groundMarkers} from './ground-markers.js';
import {trailheadTags} from './route-display.js';
import {loupe} from './loupe.js';
import {terrainStrokes} from './terrain-strokes.js';
import {twoFingerSwipe,holdToMove,orbitModifier} from './gestures.js';
import {crossingsFor,stretch,crossingLabel,crossingTag} from './crossings.js';
import {steepnessFor} from './steepness.js';
import {heldRecently} from './hold.js';
import {chevron,parkingImage} from './lmap.js';
// Routes saved without editable anchors (imports, older routes) get them the same way the 2D map does.
import {displayedRouting,legSelection,metres,routeStrokeWidth} from './route-edit.js';
import {imageData,pixelHeight as height} from './dem.js';
import {installSnow,snowTiles,snowOn,SNOW_ZOOM,SNOW_CREDIT} from './snow.js';
const TOPO='https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}',SATELLITE='https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
// Hybrid's topo share (0–1), set by the Layers menu slider; the same blend is used in 3D.
// A blue sky fading to a hazy horizon; distant ridges fade into the same haze instead of ending at a hard edge.
const SKY={'sky-color':'#5d8fc9','horizon-color':'#dce8f2','fog-color':'#e4ecf1','fog-ground-blend':.75,'horizon-fog-blend':.55,'sky-horizon-blend':.7,'atmosphere-blend':0};
// Dark mode: a quiet night sky (deep navy, a faintly lit horizon) whose haze matches the dark ground. Red night mode: near
// black with a dim red horizon, so nothing bright reaches dark-adapted eyes.
const NIGHT_SKY={...SKY,'sky-color':'#0b1322','horizon-color':'#26344a','fog-color':'#1b232b','sky-horizon-blend':.8};
const RED_SKY={...SKY,'sky-color':'#030000','horizon-color':'#2a0606','fog-color':'#120303','sky-horizon-blend':.8};
export const skyNow=()=>document.body.classList.contains('night')?RED_SKY:document.body.classList.contains('dark')?NIGHT_SKY:SKY;
// Imagery bases: Satellite and Hybrid draw USDA NAIP aerials (server-cached, lower 48) over Esri; Mapbox draws
// Mapbox Satellite (512 px tiles) when the server has a token.
export const isImagery=base=>['satellite','hybrid','mapbox'].includes(base);
const NAIP={type:'raster',tiles:[location.origin+'/api/imagery-tile/{z}/{x}/{y}.webp'],tileSize:256,minzoom:12,maxzoom:18,bounds:[-125,24.3,-66.8,49.5],attribution:'Aerial: USDA NAIP via Microsoft Planetary Computer'};
const mapboxSource=token=>({type:'raster',tiles:[`https://api.mapbox.com/styles/v1/mapbox/satellite-v9/tiles/512/{z}/{x}/{y}${devicePixelRatio>1?'@2x':''}?access_token=${encodeURIComponent(token)}`],tileSize:512,maxzoom:20,attribution:'© Mapbox © Maxar'});
const visible=on=>on?'visible':'none';
// Under the map tiles, the same map at low detail (tile zoom COARSE at most): a handful of tiles that arrive almost at
// once, so the ground is never blank while the sharp tiles load over it.
const COARSE=13;
// The trail lines over the photos wait for the coarse ground under them, then fade in (FADE_IN ms); never more than
// HOLD ms. Their opacity properties, by layer type.
const HOLD=3000,FADE_IN=250,OPACITY={line:['line-opacity'],symbol:['text-opacity','icon-opacity'],fill:['fill-opacity'],circle:['circle-opacity','circle-stroke-opacity']};
// Ahead of a flight to a hike or route: at most this many map tiles of where it lands are fetched.
const PREFETCH=64;
const tileUrl=(template,z,x,y)=>template.replace('{z}',z).replace('{x}',x).replace('{y}',y);
/** The tiles (z, x, y) covering a box at zoom z. */
function tilesFor([[w,s],[e,n]],z){const k=2**z,tx=lng=>Math.floor((lng+180)/360*k),ty=lat=>{const r=lat*Math.PI/180;return Math.floor((1-Math.log(Math.tan(r)+1/Math.cos(r))/Math.PI)/2*k);};
  const out=[];for(let x=tx(w);x<=tx(e);x++)for(let y=ty(n);y<=ty(s);y++)out.push([z,(x%k+k)%k,y]);return out;}
const hybridBlend=()=>{const v=parseFloat(getComputedStyle(document.body).getPropertyValue('--hybrid-topo'));return Number.isFinite(v)?v:.5;};
export class TerrainTools {
  constructor(map,toast,getDoc,installMapDrawing,makeBookmarkPins){this.makeBookmarkPins=makeBookmarkPins;this.installMapDrawing=installMapDrawing;this.map=map;this.toast=toast;this.getDoc=getDoc;this.layers=[];this.overlayGeneration=0;this.listen2D();
    // ⌘-drag on the 2D map switches to 3D and keeps going as a tilt/rotate of that same drag. Listening on the shell in
    // the capture phase stops the 2D map (pan, point drag, trace) from also acting on it.
    const shell=document.querySelector('.map-shell'),flat=map.getContainer(),onFlat=e=>!this.view3D&&!flat.classList.contains('space-pan')&&orbitModifier(e)&&e.button===0&&flat.contains(e.target);
    const cursor=e=>shell.classList.toggle('orbit-cursor',orbitModifier(e));
    for(const type of ['keydown','keyup','blur'])window.addEventListener(type,cursor);
    shell.addEventListener('pointerenter',cursor);
    shell?.addEventListener('pointerdown',e=>{if(onFlat(e))e.stopPropagation();},true);
    shell?.addEventListener('mousedown',e=>{if(!onFlat(e))return;e.preventDefault();e.stopPropagation();this.pendingTurn={x:e.clientX,y:e.clientY};
      // The click that ends this drag must not add a route point on the 2D map underneath.
      const swallow=ev=>{ev.stopPropagation();ev.preventDefault();};
      const end=()=>{this.pendingTurn=null;window.removeEventListener('mouseup',end,true);window.removeEventListener('blur',end);flat.addEventListener('click',swallow,true);setTimeout(()=>flat.removeEventListener('click',swallow,true),300);};
      window.addEventListener('mouseup',end,true);window.addEventListener('blur',end);document.getElementById('view-3d')?.click();},true);}
  clear(){this.overlayGeneration++;this.layers.forEach(l=>l.remove());this.layers=[];}
  show(kind,options){
    if(![options.min,options.max,options.low,options.high].every(Number.isFinite)||options.min<0||options.max>90||options.min>options.max||options.low>options.high)throw Error('Use valid slope and elevation ranges.');
    this.clear();const map=this.map,generation=this.overlayGeneration,current=()=>generation===this.overlayGeneration,toast=this.toast;
    const Analysis=L.GridLayer.extend({createTile(coords,done){const canvas=L.DomUtil.create('canvas');canvas.width=canvas.height=256;const zoom=coords.z;
      imageData(zoom,coords.x,coords.y).then(data=>{if(!current())return done(null,canvas);const ctx=canvas.getContext('2d'),out=ctx.createImageData(256,256),lat=(Math.atan(Math.sinh(Math.PI*(1-2*(coords.y+.5)/2**zoom)))*180/Math.PI),resolution=156543.03392*Math.cos(lat*Math.PI/180)/2**zoom;
        for(let y=1;y<255;y++)for(let x=1;x<255;x++){const h=height(data,x,y),east=(height(data,x+1,y)-height(data,x-1,y))/(2*resolution),north=(height(data,x,y-1)-height(data,x,y+1))/(2*resolution),slope=Math.atan(Math.hypot(east,north))*180/Math.PI,aspect=(Math.atan2(-east,-north)*180/Math.PI+360)%360;let rgb;
          if(kind==='elevation'){if(h<options.low||h>options.high)continue;rgb=[211,126,43];}
          else if(kind==='aspect'){if(options.aspect!=='all'&&Math.abs(((aspect-Number(options.aspect)+540)%360)-180)>22.5)continue;const hue=aspect/60,c=150,x1=c*(1-Math.abs(hue%2-1));rgb=hue<1?[c,x1,0]:hue<2?[x1,c,0]:hue<3?[0,c,x1]:hue<4?[0,x1,c]:hue<5?[x1,0,c]:[c,0,x1];rgb=rgb.map(v=>v+60);}
          else {if(slope<options.min||slope>options.max)continue;rgb=slope<25?[103,158,65]:slope<30?[228,207,50]:slope<35?[231,143,40]:slope<40?[214,66,54]:slope<45?[147,68,166]:[65,117,209];}
          const i=(y*256+x)*4;out.data[i]=rgb[0];out.data[i+1]=rgb[1];out.data[i+2]=rgb[2];out.data[i+3]=140;
        }ctx.putImageData(out,0,0);done(null,canvas);
      }).catch(error=>{done(error,canvas);if(current())toast(error.message);});return canvas;}});
    const layer=new Analysis({tileSize:256,maxNativeZoom:15,maxZoom:19,minZoom:8,opacity:.8,attribution:'Terrain: USGS 3DEP 1 m lidar where surveyed · <a href="https://mapterhorn.com/attribution" target="_blank" rel="noopener">© Mapterhorn</a>; Mapzen / AWS elsewhere'}).addTo(map);this.layers.push(layer);
  }
  async viewshed(){
    this.clear();const generation=this.overlayGeneration;try{
      this.toast('Computing a 1.5 km terrain viewshed…');const center=this.map.getCenter(),z=12,n=2**z,latScale=111195,lngScale=latScale*Math.cos(center.lat*Math.PI/180),size=65,radius=1500,grid=new Float32Array(size*size),positions=[];
      for(let y=0;y<size;y++)for(let x=0;x<size;x++){const p={lat:center.lat+(1-2*y/(size-1))*radius/latScale,lng:center.lng+(2*x/(size-1)-1)*radius/lngScale},xf=(p.lng+180)/360*n,yf=(1-Math.asinh(Math.tan(p.lat*Math.PI/180))/Math.PI)/2*n;positions.push({x:Math.floor(xf),y:Math.floor(yf),px:Math.floor((xf%1)*256),py:Math.floor((yf%1)*256)});}
      const unique=new Map();positions.forEach(p=>unique.set(`${p.x}/${p.y}`,p));await Promise.all([...unique.values()].map(p=>imageData(z,p.x,p.y)));
      if(generation!==this.overlayGeneration)return;
      for(let i=0;i<positions.length;i++){const p=positions[i];grid[i]=height(await imageData(z,p.x,p.y),p.px,p.py);}
      if(generation!==this.overlayGeneration)return;
      const canvas=document.createElement('canvas');canvas.width=canvas.height=size;const ctx=canvas.getContext('2d'),pixels=ctx.createImageData(size,size),mid=(size-1)/2,observer=grid[mid*size+mid]+1.7;
      for(let y=0;y<size;y++)for(let x=0;x<size;x++){const dx=x-mid,dy=y-mid,len=Math.hypot(dx,dy);if(len>mid)continue;const targetSlope=(grid[y*size+x]-observer)/(len||1);let visible=true;const steps=Math.ceil(len*1.5);for(let s=1;s<steps;s++){const t=s/steps,ix=Math.round(mid+dx*t),iy=Math.round(mid+dy*t),d=len*t;if((grid[iy*size+ix]-observer)/Math.max(.1,d)>targetSlope+.001){visible=false;break;}}const i=(y*size+x)*4;pixels.data.set(visible?[88,184,67,145]:[77,82,73,85],i);}
      ctx.putImageData(pixels,0,0);const bounds=[[center.lat-radius/latScale,center.lng-radius/lngScale],[center.lat+radius/latScale,center.lng+radius/lngScale]],overlay=L.imageOverlay(canvas.toDataURL(),bounds,{opacity:.85,attribution:'Approximate terrain-only viewshed · Mapzen/AWS'}).addTo(this.map),marker=L.circleMarker(center,{radius:5,color:'#f9f4d4',fillColor:'#275c37',fillOpacity:1}).bindTooltip('Viewshed observer · 1.7 m above terrain').addTo(this.map);this.layers.push(overlay,marker);this.toast('Terrain only. Green visible, gray obstructed.');
    }catch(e){if(generation===this.overlayGeneration)this.toast(e.message);}
  }
  // 3D is a mode of the main map, not a separate window: the same screen switches to a tilted terrain view
  // (MapLibre) with every button, sheet and tab still on top, and switches back to the 2D map where it left off.
  // Views that draw on the 2D map only (a track, another route's preview) bring it back.
  listen2D(){
    window.addEventListener('myposition',e=>{this.lastPosition=e.detail;});
    // The 3D scene is built for one appearance: a switch (Light/Dark, or the device changing) reopens it in the other.
    // A switch made while the scene is still loading is picked up when it finishes (see ready()).
    window.addEventListener('themechange',()=>{try{this.view3D?.scene?.setSky?.(skyNow());}catch{}if(!this.view3D?.loaded||this.view3D.dark===document.body.classList.contains('dark'))return;const base=this.base3D;this.exit3D();this.toggle3D(base);});
    window.addEventListener('need-2d',()=>{if(this.view3D)this.settleTo2D();});}
  // Topo and Terrain are vector basemaps when the server serves them; switching to or from one rebuilds the 3D view.
  isVector(base){return !!this.vectorBasemap&&(base==='topo'||base==='terrain');}
  setVectorBasemap(on){const base=this.base3D,was=this.isVector(base);this.vectorBasemap=on;
    if(this.view3D&&was!==this.isVector(base)){this.exit3D();this.toggle3D(base);}}
  async style3D(gl,base,dark,raster){
    const {vectorBasemap,trailOutline,trailOverlay}=await import('./basemap.js');
    // The trail layer (every trail once, lib/trailtiles.mjs) lies on the terrain; a trail in a tunnel is underground.
    const aboveGround=l=>l.id.startsWith('rc-')?{...l,filter:l.filter?['all',l.filter,['!=',['get','tunnel'],1]]:['!=',['get','tunnel'],1]}:l;
    if(!this.isVector(base)){
      // Satellite photos get the trail layer; the USGS paper maps have their trails printed in (hidden there).
      const t=trailOverlay({dark:true}),shown=isImagery(base)?'visible':'none';
      return {...raster,glyphs:raster.glyphs||`${location.origin}/api/basemap-assets/fonts/{fontstack}/{range}.pbf`,sources:{...raster.sources,...t.sources},
        layers:[...raster.layers,...t.layers.map(aboveGround).map(l=>({...l,layout:{...(l.layout||{}),visibility:shown}}))]};}
    const v=vectorBasemap(base,{gl,dem:'shade',dark,outline:await trailOutline()});
    // The raster layers stay (hidden) so basemap switching code finds them.
    const hidden=raster.layers.map(l=>({...l,layout:{...(l.layout||{}),visibility:'none'}}));
    // Tunnelled roads are underground in 3D: hidden (their portals are drawn instead). Bridge roads stay flat on the
    // ground here too; the raised decks drawn over them carry the road across.
    const {buildingLayer,roadLayers}=await import('./structures3d.js');
    // Tunnels are underground: their roads and trails are not drawn over the ground above (a route goes in at one mouth).
    const layers=roadLayers(v.layers.map(l=>/^roads_tunnels/.test(l.id)?{...l,layout:{...(l.layout||{}),visibility:'none'}}:/^trails(-casing)?$/.test(l.id)?{...l,filter:['all',l.filter,['!',['has','is_tunnel']]]}:aboveGround(l)),{dark,lat:this.map.getCenter().lat});
    const firstLabel=layers.findIndex(l=>l.type==='symbol');
    layers.splice(firstLabel<0?layers.length:firstLabel,0,buildingLayer(dark));
    return {...raster,glyphs:v.glyphs,sprite:v.sprite,sources:{...raster.sources,...v.sources},layers:[...hidden,...layers]};}
  setMapboxToken(token){
    this.mapboxToken=token;
    const scene=this.view3D?.scene;
    if(this.view3D?.loaded&&scene&&!scene.getSource('mapbox')){
      scene.addSource('mapbox',mapboxSource(token));
      scene.addLayer({id:'mapbox',type:'raster',source:'mapbox',layout:{visibility:visible(this.base3D==='mapbox')}},'topo-overlay');
    }
  }
  setBase(base){const was=this.base3D;if(this.view3D&&was!==base&&(this.isVector(was)||this.isVector(base))){this.base3D=base;this.exit3D();this.toggle3D(base);return;}
    this.base3D=base;if(!this.view3D?.loaded)return;const satellite=isImagery(base),scene=this.view3D.scene;
    // On the raster maps the trail layer shows over the photos only (the paper maps have their trails printed in).
    if(!this.isVector(base))for(const l of scene.getStyle()?.layers||[])if(l.id.startsWith('rc-'))scene.setLayoutProperty(l.id,'visibility',satellite?'visible':'none');
    // Paper maps follow the dark appearance; photos never do.
    if(scene.getLayer('base')){const dark=document.body.classList.contains('dark')&&!satellite;for(const [k,v] of Object.entries(dark?{'raster-brightness-min':.9,'raster-brightness-max':.07,'raster-hue-rotate':180,'raster-saturation':-.25}:{'raster-brightness-min':0,'raster-brightness-max':1,'raster-hue-rotate':0,'raster-saturation':0}))for(const id of ['base-coarse','base'])if(scene.getLayer(id))scene.setPaintProperty(id,k,v);}scene.getLayer('naip')&&scene.setLayoutProperty('naip','visibility',visible(base==='satellite'||base==='hybrid'));scene.getLayer('mapbox')&&scene.setLayoutProperty('mapbox','visibility',visible(base==='mapbox'));scene.getSource('coarse')?.setTiles?.([satellite?SATELLITE:TOPO]);if(satellite&&!isImagery(was))this.view3D.holdTrails?.();const src=this.view3D.scene.getSource('base');src?.setTiles?.([satellite?SATELLITE:TOPO]);if(src)src.maxzoom=satellite?19:16;this.view3D.scene.getLayer('hillshade')&&this.view3D.scene.setPaintProperty('hillshade','hillshade-exaggeration',satellite?.12:.35);scene.setLayoutProperty('topo-overlay','visibility',visible(base==='hybrid'));scene.setPaintProperty('topo-overlay','raster-opacity',base==='hybrid'?hybridBlend():0);document.querySelector('#map3d')?.setAttribute('data-base',base);this.view3D.remember?.();this.applySeason();}
  async toggle3D(base=this.base3D||'topo'){
    if(this.view3D)return this.exit3D();
    const flat=document.getElementById('map');
    const host=document.createElement('div');host.id='map3d';host.setAttribute('aria-label','3D terrain map');flat.before(host);
    const destination=this.launchDestination,launch=window.firstMap;
    const starting=!!(destination&&launch);
    if(starting)flat.style.visibility='hidden';
    const failed=message=>{
      host.remove();if(this.view3D!==view)return;
      this.view3D=null;this.launchDestination=null;flat.style.visibility='';this.toast(message);
    };
    const view={host,scene:null,pins:[]};this.view3D=view;this.base3D=base;
    let gl;
    try{gl=await import('/maplibre/maplibre-gl.mjs');}catch{return failed('3D unavailable. Check your connection.');}
    if(this.view3D!==view){host.remove();return;}
    if(!document.getElementById('maplibre-css')){const link=document.createElement('link');link.id='maplibre-css';link.rel='stylesheet';link.href='/maplibre/maplibre-gl.css';document.head.append(link);}
    const c=this.map.getCenter(),satellite=isImagery(base);
    // Vector maps have bridge data: their elevation tiles come through carve.js, lowered under the bridges.
    // Elevation always comes through the server tile loader (it mends gaps in the lidar); it is carved under bridges only
    // on the vector maps, where the bridge decks are drawn. The hillshade reads the uncarved ground.
    // The mountains rise from flat ground as 3D opens (not with reduced motion): the coarse ground is fetched first.
    const calm=matchMedia('(prefers-reduced-motion: reduce)').matches;
    // Ground-anchored overlays stay hidden through the first settled frame.
    if(starting||!calm)host.classList.add('ground-rising');
    let scene,installSceneContours,terrainTiles,carved;
    try{
      terrainTiles=(await import('./carve.js')).carvedTerrain(gl);
      carved=this.isVector(base)?terrainTiles:null;
      const rawDem=terrainTiles.url(true),dem=carved?carved.url():rawDem,shadeDem=terrainTiles.url(true,true);
      ({installSceneContours}=await import('./basemap.js'));
      // Leaflet zooms count 256-px tiles, MapLibre's 512-px tiles: one level apart.
      // A camera restored after a page reload carries its own exact place and zoom (used once).
      // Back to 3D with the 2D map not moved since leaving it: the same place, zoom, tilt and heading as before.
      view.dark=document.body.classList.contains('dark');
      const style=await this.style3D(gl,base,view.dark,{version:8,sources:{coarse:{type:'raster',tiles:[satellite?SATELLITE:TOPO],tileSize:256,maxzoom:COARSE},base:{type:'raster',tiles:[satellite?SATELLITE:TOPO],tileSize:256,maxzoom:satellite?19:16,attribution:satellite?'© Esri, Maxar, Earthstar Geographics':'USGS The National Map'},topo:{type:'raster',tiles:[TOPO],tileSize:256,maxzoom:16,attribution:'USGS The National Map'},terrain:{type:'raster-dem',tiles:[dem],tileSize:256,maxzoom:17,encoding:'terrarium',attribution:'Terrain: USGS 3DEP 1 m lidar · <a href="https://mapterhorn.com/attribution" target="_blank" rel="noopener">© Mapterhorn</a> · Mapzen / AWS'},shade:{type:'raster-dem',tiles:[shadeDem],tileSize:256,maxzoom:17,encoding:'terrarium'},naip:NAIP,...(this.mapboxToken?{mapbox:mapboxSource(this.mapboxToken)}:{})},layers:[...['base-coarse','base'].map(id=>({id,type:'raster',source:id==='base'?'base':'coarse',...(view.dark&&!satellite?{paint:{'raster-brightness-min':.9,'raster-brightness-max':.07,'raster-hue-rotate':180,'raster-saturation':-.25}}:{})})),{id:'naip',type:'raster',source:'naip',layout:{visibility:visible(base==='satellite'||base==='hybrid')}},...(this.mapboxToken?[{id:'mapbox',type:'raster',source:'mapbox',layout:{visibility:visible(base==='mapbox')}}]:[]),{id:'topo-overlay',type:'raster',source:'topo',layout:{visibility:visible(base==='hybrid')},paint:{'raster-opacity':base==='hybrid'?hybridBlend():0}},{id:'hillshade',type:'hillshade',source:'shade',paint:{'hillshade-exaggeration':satellite?.12:.35}}],terrain:{source:'terrain',exaggeration:calm?1:0},sky:skyNow()});
      if(this.view3D!==view){host.remove();return;}
      const flat=this.camera3D?.flat,still=!flat||(this.map.distance([flat.lat,flat.lng],this.map.getCenter())<1&&Math.abs(this.map.getZoom()-flat.zoom)<.01);
      const current=this.map.getCenter();
      const at=this.camera3D?.center&&still?this.camera3D:null;
      // A head start on the coarse tile under the centre; the rest of the view's follow once its camera is known (warmView).
      {const lng=at?.center?.[0]??current.lng,lat=at?.center?.[1]??current.lat;terrainTiles.warm(lng,lat,at?.zoom??Math.max(0,this.map.getZoom()-1),{west:lng,east:lng,south:lat,north:lat});}
      scene=new gl.Map({container:host,fadeDuration:0,center:at?.center||[current.lng,current.lat],zoom:at?.zoom??Math.max(0,this.map.getZoom()-1),pitch:this.camera3D?.pitch??60,bearing:this.camera3D?.bearing??0,maxPitch:80,maxZoom:18.5,dragRotate:true,touchPitch:true,attributionControl:{compact:true},style});parkingImage(scene);
    }catch(e){return failed('3D terrain could not start: '+(e.message||'WebGL is unavailable on this device.'));}
    if(this.view3D!==view){scene.remove();host.remove();return;}
    if(this.camera3D)this.camera3D={pitch:scene.getPitch(),bearing:scene.getBearing()};
    view.scene=scene;view.gl=gl;host.setAttribute('data-base',base);
    // 3D shows as soon as its map is drawn, still flat: the rise is the way in. A slow tile can't hide 3D indefinitely.
    const reveal=()=>{if(this.view3D===view)flat.style.visibility='hidden';};
    view.restore=[];
    // Keep the hidden 2D map on the same place and zoom: snapping tolerance and new points follow what you see.
    let fromScene=false;
    // Remembered (on opening and after every move) so a page reload reopens 3D just as it was.
    const remember=view.remember=()=>{if(this.view3D!==view)return;const c=scene.getCenter();window.dispatchEvent(new CustomEvent('view3d',{detail:{base:this.base3D,center:[+c.lng.toFixed(6),+c.lat.toFixed(6)],zoom:+scene.getZoom().toFixed(2),pitch:+scene.getPitch().toFixed(1),bearing:+scene.getBearing().toFixed(1)}}));};
    scene.once('load',remember);
    scene.on('moveend',e=>{if(this.view3D!==view)return;const c=scene.getCenter();remember();
      // A move made to follow the 2D map is not sent back to it: the two would chase each other without end (rapid taps on
      // ⌖ froze the page that way, each new ease interrupting the last and firing moveend again).
      if(e?.rcFollow){if(e.rcFollow===view.follow)view.follow=null;return;}if(view.follow)return;fromScene=true;try{this.map.setView([c.lat,c.lng],Math.min(19,Math.round(scene.getZoom()+1)),{animate:false});}finally{fromScene=false;}});
    // …and the other way: anything that moves the 2D map (following your position, search, opening a route) moves 3D too.
    let flatCenter=this.map.getCenter(),flatZoom=this.map.getZoom();
    const follow2D=e=>{const c=this.map.getCenter(),level=this.map.getZoom(),same=c.lat===flatCenter.lat&&c.lng===flatCenter.lng&&level===flatZoom;flatCenter=c;flatZoom=level;
      if(e.resizeOnly||same||fromScene||this.view3D!==view)return;const z=level-1,s=scene.getCenter(),k=111320*Math.cos(c.lat*Math.PI/180);
      const zoom=Math.abs(scene.getZoom()-z)>.6;if(!zoom&&Math.hypot((s.lng-c.lng)*k,(s.lat-c.lat)*110540)<2)return;// already there
      const follow=view.follow=Symbol(),far=Math.hypot((s.lng-c.lng)*k,(s.lat-c.lat)*110540)>20000;
      // A far move (search, going to a route) lands at once, and the new ground rises there.
      scene.easeTo({center:[c.lng,c.lat],...(zoom?{zoom:z}:{}),duration:far?0:400},{rcFollow:follow});};
    this.map.on('moveend',follow2D);
    view.restore.push(()=>this.map.off('moveend',follow2D));
    if(!starting){
      const revealTimer=setTimeout(reveal,2500);view.restore.push(()=>clearTimeout(revealTimer));
      scene.once('idle',reveal);
      const drawn=e=>{if(e.sourceId==='terrain'||e.sourceId==='shade'||!e.isSourceLoaded)return;scene.off('sourcedata',drawn);scene.once('render',()=>requestAnimationFrame(reveal));};
      scene.on('sourcedata',drawn);
    }
    // ---- Mountains rise: the ground's height eases from 0 to full over ~900 ms once its first tiles are in. ----
    // The height scale is set on the live terrain (rebuilding it with setTerrain each frame would drop its meshes
    // and textures); the camera's ground level follows, so the camera rides up with the slope and never ends inside it.
    const lift=k=>{const terrain=scene.terrain;if(!terrain)return;
      try{terrain.exaggeration=k;if(terrain.coverage)terrain.coverage.exaggeration=k;const tr=scene.transform;
        // A programmatic move (fit, follow, search) holds the camera's ground level itself until it ends: not written over.
        if(!scene.isMoving())tr.setElevation(terrain.getElevationForLngLat(tr.center,tr.tileZoom)||0);tr.setMinElevationForCurrentTile(terrain.getMinTileElevationForLngLatZoom(tr.center,tr.tileZoom)||0);
        scene.painter.markTerrainDepthDirty();}
      catch{if(k===1)try{scene.setTerrain({source:'terrain',exaggeration:1});}catch{}}// another MapLibre: no rise, full height
      scene.triggerRepaint();};
    let frame=0,waitRise=null;
    // The coarse ground for what the camera really sees: a pitched view reaches far beyond its centre, towards the horizon.
    const warmView=()=>{const c=scene.getCenter();let area;try{const b=scene.getBounds();area={west:b.getWest(),south:b.getSouth(),east:b.getEast(),north:b.getNorth()};}catch{}
      terrainTiles.warm(c.lng,c.lat,scene.getZoom(),area);};
    // Whatever keeps its own heights (bridge decks, drawn lines) is done again once the ground stands still.
    // Pins (bookmarks, waypoints, people, tags) are anchored to the ground: while it rises they would ride down and back up,
    // so they wait hidden and fade in with the lines once it stands still.
    const arrows=on=>{if(scene.getLayer('route-arrows'))scene.setPaintProperty('route-arrows','icon-opacity',on?1:0);};
    const settle=()=>{view.rising=false;lift(1);ink.fade(true);arrows(true);view.rebuild?.();requestAnimationFrame(()=>{if(!view.rising)view.host.classList.remove('ground-rising');});};// lines: placed once on the standing ground, faded in
    const stopRise=()=>{waitRise?.();waitRise=null;if(!view.rising)return;cancelAnimationFrame(frame);settle();};
    const rise=()=>{waitRise=null;if(this.view3D!==view)return;cancelAnimationFrame(frame);reveal();
      const from=performance.now();view.rising=true;view.host.classList.add('ground-rising');lift(0);view.rebuild?.();
      const step=now=>{if(this.view3D!==view)return;const k=Math.min(1,(now-from)/900);
        if(k<1){lift(1-(1-k)**3);frame=requestAnimationFrame(step);}else settle();};
      frame=requestAnimationFrame(step);};
    // Flat now (the drawn lines fade out: they are not re-projected through the rise); up once the ground you are
    // looking at has heights: under the middle of the view and the lower middle, its own tile or a coarser one
    // standing in. Edge tiles alone do not start it. After 4 s it rises anyway.
    const groundReady=()=>{try{const terrain=scene.terrain,box=scene.getCanvas();
      return [scene.getCenter(),scene.unproject([box.clientWidth/2,box.clientHeight*.75])].every(p=>terrain.getDrawnElevationForLngLat(p)!==undefined);}catch{return false;}};
    let awaitingLaunch=starting;
    const riseWhenReady=()=>{
      if(this.view3D!==view)return;
      if(awaitingLaunch){
        view.rising=true;ink.fade(false);arrows(false);
        destination.then(()=>{
          if(!launch.pending||this.view3D!==view)return;
          const source=()=>this.isVector(this.base3D)?'protomaps':this.base3D==='mapbox'&&scene.getSource('mapbox')?'mapbox':'base';
          const groundDrawn=()=>{
            const manager=scene.terrain?.tileManager,visible=manager?.getRenderableTiles();
            return visible?.length>0&&visible.every(({tileID})=>manager.getSourceTile(tileID,true)?.dem);
          };
          view.restore.push(launch.watch(scene,source,groundDrawn));
        });
        launch.revealed.then(()=>{
          if(this.view3D!==view)return;
          awaitingLaunch=false;this.launchDestination=null;
          if(calm){settle();return;}
          // The first visible frame is level ground while the two matching covers fade away.
          const timer=setTimeout(rise,250);
          waitRise=()=>clearTimeout(timer);
        });
        return;
      }
      if(calm)return;
      stopRise();arrows(false);view.rising=true;view.host.classList.add('ground-rising');lift(0);ink.fade(false);
      const go=()=>{if(waitRise!==cancel)return;cancel();rise();},check=()=>{if(groundReady())go();},onData=e=>{if(e.sourceId==='terrain')check();};
      const cap=setTimeout(go,4000),poll=setInterval(check,200),cancel=()=>{clearTimeout(cap);clearInterval(poll);scene.off('sourcedata',onData);};
      waitRise=cancel;scene.on('sourcedata',onData);};
    view.restore.push(()=>{waitRise?.();cancelAnimationFrame(frame);});
    // Never while you pan or zoom: your gesture ends a rise at once, at full height.
    scene.on('movestart',e=>{if(e.originalEvent&&!awaitingLaunch)stopRise();});
    // A far jump that is not your own drag (search, opening a route, fit): the new place rises too.
    {let left=scene.getCenter();scene.on('movestart',()=>{left=scene.getCenter();});
      scene.on('moveend',e=>{if(this.view3D!==view||!view.loaded||e.originalEvent||calm||awaitingLaunch)return;const now=scene.getCenter();
        if(Math.hypot((now.lng-left.lng)*111320*Math.cos(now.lat*Math.PI/180),(now.lat-left.lat)*110540)<20000)return;
        warmView();riseWhenReady();});}
    // Raised bridge decks and tunnel portals, rebuilt for what is on screen as the view settles.
    if(carved)import('./structures3d.js').then(({structures,structureLayers,bridgeSpans,distinctStructures,underBridges,outsideTunnels,roadEnds,roadEndLayers,apronLayer,railPostImage})=>{
      const dark=document.body.classList.contains('dark');
      let last='',roadsAt='',roads=null;
      const build=key=>{if(scene.getZoom()<13.5||view.rising){ink.set('deck',[]);scene.getSource('structures-3d')?.setData({type:'FeatureCollection',features:[]});return;}
        const feats=scene.querySourceFeatures('protomaps',{sourceLayer:'roads',filter:['any',['has','is_bridge'],['has','is_tunnel']]});
        // Carve only the terrain mesh. Lighting the cut walls with hillshade would outline the excavation.
        if(carved.addSpans(bridgeSpans(feats))){scene.getSource('terrain')?.setTiles([carved.url()]);return false;}
        // The rounded ends of the close-up roads (their lines end square, for the bridges).
        if(roadsAt!==key){roadsAt=key;roads=scene.getZoom()>=15&&scene.getLayer(roadEndLayers.before)?scene.querySourceFeatures('protomaps',{sourceLayer:'roads'}):null;
          if(roads){const ends=roadEnds(roads);
            if(scene.getSource('road-ends'))scene.getSource('road-ends').setData(ends);else{scene.addSource('road-ends',{type:'geojson',data:ends,tolerance:0});for(const l of roadEndLayers(dark))scene.addLayer(l,roadEndLayers.before);
              const ids=scene.getStyle().layers.map(l=>l.id),after=ids[ids.indexOf('roads-3d-centre')+1];scene.addLayer(apronLayer(dark),after);}}}
        // Recorded tracks that went under one of these bridges are drawn through the opening (see drawHistory).
        {const bridges=distinctStructures(feats).filter(s=>s.props.is_bridge),key=bridges.map(s=>s.key).sort().join('|');if(key!==view.bridgeKey){view.bridgeKey=key;view.throughBridges=line=>underBridges(line,bridges);view.drawHistory?.();}}
        // Routes and tracks go into a tunnel at one mouth and come out of the other: their lines stop inside it.
        {const tunnels=distinctStructures(feats).filter(s=>s.props.is_tunnel),key=tunnels.map(s=>s.key).sort().join('|');if(key!==view.tunnelKey){view.tunnelKey=key;view.inTunnels=tunnels.length?line=>outsideTunnels(line,tunnels):null;view.redrawLines?.();view.drawViewed?.();view.drawHistory?.();view.overlayJSON=null;view.drawOverlay?.();}}
        const d=this.getDoc(),paths=[...(document.body.dataset.editing==='1'&&d.points?.length>1?[{coords:d.points.map(p=>[p.lng,p.lat]),color:d.color||'#274e3c',width:routeStrokeWidth(d.weight),casing:'#e4f2a4'}]:[]),...(this.viewed?.lines||[]).map(coords=>({coords,color:this.viewed.color,width:5,casing:'#ffffff'}))];
        const data=structures(feats,ll=>scene.queryTerrainElevation({lng:ll[0],lat:ll[1]})??NaN,{ends:ll=>carved.ground(ll[0],ll[1]),paths,roads:roads||[],gap:2*40075016.7*Math.cos(scene.getCenter().lat*Math.PI/180)/(8192*2**Math.min(18,Math.floor(scene.getZoom())))});
        const deck=[],edges=[];
        data.features=data.features.filter(f=>{const p=f.properties;if(p.part!=='path')return true;
          const line=[f.geometry.coordinates];edges.push({...stroke(line,p.casing,p.width+3,.9),elevation:p.elevation});
          deck.push({...stroke(line,p.color,p.width),elevation:p.elevation});return false;});
        ink.set('deck',[...edges,...deck]);
        if(scene.getSource('structures-3d'))scene.getSource('structures-3d').setData(data);
        else{// Unsimplified (tolerance 0) and with a wide buffer: each piece's anchor hole (see structures3d.js) must reach the tiles.
          scene.addSource('structures-3d',{type:'geojson',data,tolerance:0,buffer:512});const before=ink.id;
          scene.addImage('bridge-rail-posts',railPostImage(dark));
          for(const l of structureLayers(dark,c.lat))scene.addLayer(l,before);}
        // The tunnel mouths cover the ends of the route and track lines going in.
        for(const id of ['tunnel-mouth-shade','tunnel-mouths'])if(scene.getLayer(id))scene.moveLayer(id);};
      view.rebuild=()=>{last='';scene.triggerRepaint();};
      scene.on('sourcedata',e=>{if(!e.tile&&e.sourceDataType!=='content')return;
        if(e.sourceId==='protomaps')roadsAt=last='';else if(e.sourceId==='terrain')last='';});
      scene.on('idle',()=>{if(this.view3D!==view)return;const c=scene.getCenter(),key=`${c.lng.toFixed(4)},${c.lat.toFixed(4)},${scene.getZoom().toFixed(1)},${Math.round(scene.getPitch())},${Math.round(scene.getBearing())}`;
        if(key===last)return reveal();last=build(key)===false?'':key;if(scene.getZoom()<13.5)reveal();});});
    // Map credits start folded into the ⓘ, as on the flat map (MapLibre opens them on load).
    {const fold=()=>{host.querySelectorAll('.maplibregl-compact-show').forEach(e=>{e.classList.remove('maplibregl-compact-show');e.removeAttribute('open');});};scene.once('idle',fold);scene.once('load',()=>setTimeout(fold,600));}
    document.body.classList.add('is-3d');
    // The floating zoom and fit buttons drive whichever map is showing.
    const focusMap=()=>window.dispatchEvent(new Event('map-focus'));
    const take=(id,fn)=>{const b=document.getElementById(id);if(!b)return;const prev=b.onclick;b.onclick=()=>{focusMap();fn();};view.restore=(view.restore||[]).concat(()=>{b.onclick=prev;});};
    take('zoom-in',()=>scene.zoomIn());take('zoom-out',()=>scene.zoomOut());
    // Compass in the right-hand column: turns with the view; a tap faces north again.
    const needle=document.querySelector('#compass .needle'),turnCompass=()=>{if(needle)needle.style.transform=`rotate(${-scene.getBearing()}deg)`;};
    // Two fingers left or right turn the view; up and down already tilt it (MapLibre's touch pitch).
    twoFingerSwipe(host,{onVertical:()=>{},onRotate:dx=>{focusMap();scene.setBearing(scene.getBearing()-dx*.4);}});
    take('compass',()=>scene.easeTo({bearing:0,duration:500}));scene.on('rotate',turnCompass);turnCompass();view.restore.push(()=>{if(needle)needle.style.transform='';});
    // Right-click, or a long press on touch screens, opens the same point menu as the flat map.
    const showMenu=(at,build)=>{view.menu?.remove();const popup=new gl.Popup({maxWidth:'300px',focusAfterOpen:false,offset:8,closeOnClick:false,className:'rc-popup'}).setLngLat(at);
      const content=build(()=>popup.remove());content.addEventListener('forecast-ready',()=>{if(popup.isOpen())popup.setLngLat(at);},{once:true});
      popup.on('close',()=>content.dispatchEvent(new Event('popup-closed')));
      view.menu=popup;return popup.setDOMContent(content).addTo(scene);};
    const pointMenu=(at,poi)=>window.dispatchEvent(new CustomEvent('map-context',{detail:{lat:at.lat,lng:at.lng,poi,show:build=>showMenu(at,build)}}));
    // MapLibre fires contextmenu for a right-click and for a 500 ms touch hold; holding a pin or route point is not a menu.
    // The click that can follow a touch long-press must not close the menu it just opened.
    const lineAt=e=>scene.getLayer('overlay-hit')&&scene.queryRenderedFeatures([[e.point.x-10,e.point.y-10],[e.point.x+10,e.point.y+10]],{layers:['overlay-hit']})[0]?.properties.line;
    // Whether it opened a menu: when not (nothing there for you), the tap goes on as usual.
    const openLine=(e,id,tap=false)=>{const detail={id,tap,at:{lat:e.lngLat.lat,lng:e.lngLat.lng},show:(p,box)=>showMenu(p,()=>box),handled:false};window.dispatchEvent(new CustomEvent('line-menu-3d',{detail}));return detail.handled;};
    let heldMenu=false,dismissMenu=false;host.addEventListener('pointerdown',()=>{heldMenu=false;dismissMenu=view.menu?.isOpen();},true);
    // A right-button press orbits the camera (tilt and turn): the orbit cursor, not the panning hand, while it is held.
    host.addEventListener('pointerdown',e=>{if(e.button===2&&e.pointerType==='mouse')host.classList.add('orbiting');},true);
    const endOrbit=()=>host.classList.remove('orbiting');for(const t of ['pointerup','pointercancel','lostpointercapture'])window.addEventListener(t,endOrbit,true);
    view.restore.push(()=>{for(const t of ['pointerup','pointercancel','lostpointercapture'])window.removeEventListener(t,endOrbit,true);});scene.on('contextmenu',e=>{e.preventDefault();if(window.L?.onMarker?.(e))return;if(bend)clearBend();heldMenu=true;
      {const id=lineAt(e);if(id&&openLine(e,id))return;}
      if(!editing()){
        const layers=['viewed','saved'].filter(id=>scene.getLayer(id));
        const found=layers.length?scene.queryRenderedFeatures([[e.point.x-8,e.point.y-8],[e.point.x+8,e.point.y+8]],{layers}):[];
        const f=found.find(f=>f.layer.id==='saved');
        const item=(!this.viewed?.activity&&found.some(f=>f.layer.id==='viewed')&&this.viewed?.item)||(f&&this.saved?.items[f.properties.i]);
        if(item){const at={lat:e.lngLat.lat,lng:e.lngLat.lng};window.dispatchEvent(new CustomEvent('route-menu-3d',{detail:{item,at,show:(p,box)=>showMenu(p,()=>box)}}));return;}
      }
      pointMenu(e.lngLat);});
    const fitRoute=()=>{
      const pts=this.getDoc().points;if(!pts.length)return;
      if(pts.length===1){scene.easeTo({center:[pts[0].lng,pts[0].lat],zoom:15});return;}
      const bounds=new gl.LngLatBounds();
      for(const p of pts)bounds.extend([p.lng,p.lat]);
      scene.fitBounds(bounds,{padding:80,pitch:scene.getPitch(),bearing:scene.getBearing(),maxZoom:15});
    };
    take('north',fitRoute);take('fit',fitRoute);
    document.getElementById('view-3d')?.setAttribute('aria-pressed','true');document.getElementById('view-3d')?.setAttribute('aria-label','Back to 2D map');
    // Cmd-drag (Ctrl-drag and right-drag also work) tilts and rotates; two fingers do the same on touch.
    let turn=null;
    const down=e=>{if(e.button!==0||!orbitModifier(e)||host.classList.contains('space-pan'))return;e.preventDefault();e.stopPropagation();turn={x:e.clientX,y:e.clientY,bearing:scene.getBearing(),pitch:scene.getPitch()};};
    const move=e=>{if(!turn)return;e.preventDefault();focusMap();scene.jumpTo({bearing:turn.bearing+(e.clientX-turn.x)*.4,pitch:Math.max(0,Math.min(80,turn.pitch-(e.clientY-turn.y)*.3))});};
    const up=()=>{turn=null;};
    host.addEventListener('mousedown',down,true);window.addEventListener('mousemove',move);window.addEventListener('mouseup',up);window.addEventListener('blur',up);
    // Entered with ⌘-drag on the 2D map and the button is still held: that drag turns the 3D view.
    if(this.pendingTurn)turn={...this.pendingTurn,bearing:scene.getBearing(),pitch:scene.getPitch()};
    view.cleanup=()=>{window.removeEventListener('mousemove',move);window.removeEventListener('mouseup',up);window.removeEventListener('blur',up);window.removeEventListener('routechange',view.redraw);window.removeEventListener('crossingschange',view.redrawLines);window.removeEventListener('steepnesschange',view.redrawGrades);};
    const cut=lines=>view.inTunnels?lines.flatMap(view.inTunnels):lines;
    // MapLibre still handles feature picking and direction arrows. Visible strokes draw in the current camera frame.
    const ink=terrainStrokes(scene,gl.MercatorCoordinate);
    const stroke=(lines,color,width,opacity=1,dash=[])=>({lines,color,width,opacity,dash});
    // A recorded hike is faint where the ground hides it from you; a route stays at full strength.
    const HIKE_GHOST=.3;
    const hit=(id,data,width)=>{const src=scene.getSource(id);if(src)src.setData(data);
      else{scene.addSource(id,{type:'geojson',data});scene.addLayer({id,type:'line',source:id,paint:{'line-width':width,'line-opacity':0}},ink.id);}};
    view.redrawLines=()=>view.redraw(false);
    view.redraw=(pins=true)=>{if(!view.loaded)return;const d=this.getDoc(),editingNow=document.body.dataset.editing==='1';
      const lines=editingNow&&d.points.length>1?cut([d.points.map(p=>[p.lng,p.lat])]):[],weight=routeStrokeWidth(d.weight);
      hit('route',{type:'MultiLineString',coordinates:lines},weight);
      if(!scene.getLayer('route-arrows')){chevron(scene);scene.addLayer({id:'route-arrows',type:'symbol',source:'route',minzoom:13,paint:{'icon-opacity':view.rising?0:1,'icon-opacity-transition':{duration:150}},layout:{'symbol-placement':'line','symbol-spacing':70,'icon-image':'rc-chevron','icon-allow-overlap':true,'icon-ignore-placement':true,'icon-rotation-alignment':'map','icon-pitch-alignment':'map'}});}
      const strokes=[stroke(lines,'#e4f2a4',weight+3,.9),stroke(lines,d.color||'#274e3c',weight,1,d.dashed?[8,6]:[])];
      for(const run of (editingNow&&steepnessFor(d.points))||[])strokes.push(stroke(cut([run.points.map(p=>[p.lng,p.lat])]),run.color,5));
      const offTrail=(editingNow&&d.routing?.legs||[]).flatMap(l=>(l.offTrail||[]).map(([a,b])=>l.points.slice(a,b+1).map(p=>[p.lng,p.lat])));
      strokes.push(stroke(cut(offTrail),'#ffffff',3,1,[3,7]));
      const found=editingNow?crossingsFor(d.points):[];
      for(const c of found){if(c.kind==='unknown'||(carved&&c.kind==='under'&&c.via==='bridge'))continue;
        const path=cut([stretch(d.points,c.from,c.to).map(([lat,lng])=>[lng,lat])]);
        if(c.kind==='under')strokes.push(stroke(path,'#ffffff',11),stroke(path,'#1d2b26',6,1,[0,15]));
        else strokes.push(stroke(path,'#1d2b26',8,.8,[3,11]));}
      ink.set('route',strokes);
      (view.crossPins||[]).forEach(m=>m.remove());view.crossPins=found.filter(c=>c.kind!=='under').map(c=>{const el=document.createElement('div');el.className=`terrain-3d-crossing ${c.kind}`;el.textContent=crossingTag(c);el.title=crossingLabel(c);el.setAttribute('aria-label',crossingLabel(c));return new gl.Marker({element:el}).setLngLat([c.lng,c.lat]).setPopup(new gl.Popup({offset:14,closeButton:false}).setText(crossingLabel(c))).addTo(scene);});
      // Late terrain details update the line and its labels while a route pin stays under the finger.
      if(!pins)return;
      const busyNow=document.body.dataset.routing==='1',routing=editingNow&&d.points?.length?displayedRouting(d):null;host.classList.toggle('editing',editingNow);
      const legs={type:'FeatureCollection',features:(document.body.dataset.editMode==='checkpoint'?[]:routing?.legs||[]).map((l,i)=>({type:'Feature',properties:{leg:i},geometry:{type:'LineString',coordinates:l.points.map(p=>[p.lng,p.lat])}})).filter(f=>f.geometry.coordinates.length>1)};
      hit('route-hit',legs,26);
      (view.anchorPins||[]).forEach(m=>m.remove());const anchors=routing?.anchors||[],closed=anchors.length>2&&metres(anchors[0],anchors.at(-1))<1,every=Math.ceil(anchors.length/300)||1;
      view.lensDots=()=>[...(closed?anchors.slice(0,-1):anchors),...(d.checkpoints||[])];// the points the lens draws around the finger
      view.anchorPins=anchors.flatMap((p,i)=>{if(closed&&i===anchors.length-1||i%every&&i!==anchors.length-1)return [];const role=i===0?'start':i===anchors.length-1?'finish':'';const el=document.createElement('div');el.className='route-point-hit terrain-3d-anchor';if(busyNow)el.style.pointerEvents='none';el.title=role?role[0].toUpperCase()+role.slice(1):`Point ${i+1}`;
        if(role==='finish'&&d.outAndBack){const label=document.createElement('span');label.className='crossing-pill turnaround';label.textContent='Turn around';el.append(label);}
        const pinned=role==='finish'&&document.body.dataset.editMode==='trace';const dot=document.createElement('span');dot.className=`route-point ${role}`;el.append(dot);
        // A waypoint on this point rides on it: one marker, as on the flat map.
        const joined=(d.checkpoints||[]).findIndex(c=>metres(c,p)<1);if(joined>=0){const pin=document.createElement('span');pin.className='checkpoint-marker joined';pin.title=d.checkpoints[joined].name;const n=document.createElement('span');n.textContent=String(joined+1);pin.append(n);el.append(pin);}const m=new gl.Marker({element:el,opacityWhenCovered:1,draggable:!busyNow&&!pinned}).setLngLat([p.lng,p.lat]).addTo(scene);
        if(!busyNow)editPin(m,p,i,'move','anchor-menu',pinned);return [m];});
      view.rebuild?.();view.pins.forEach(m=>m.remove());view.pins=(editingNow&&d.checkpoints||[]).flatMap((p,i)=>{if(editingNow&&anchors.some(a=>metres(a,p)<1))return [];const pin=document.createElement('div');pin.className='checkpoint-marker';const number=document.createElement('span');number.textContent=String(i+1);pin.append(number);pin.title=p.name;pin.setAttribute('aria-label',`Waypoint ${i+1}: ${p.name}`);const m=new gl.Marker({element:pin,anchor:'bottom',opacityWhenCovered:1,draggable:editingNow&&!busyNow}).setLngLat([p.lng,p.lat]).addTo(scene);
        if(editingNow&&!busyNow)editPin(m,p,i,'checkpoint','waypoint-menu');else m.setPopup(new gl.Popup({offset:18,closeButton:false}).setText(p.name));return m;});};
    function editPin(marker,p,index,type,menu,pinned=false){
      const el=marker.getElement(),drop=()=>{const {lat,lng}=marker.getLngLat();edit({type,index,point:{lat,lng}});};
      marker.on('dragend',drop);
      // A held point shows the magnifier above the finger, as on the flat map (it never showed in 3D).
      if(!pinned)holdToMove(el,on=>marker.setDraggable(on),()=>{const start=scene.project(p);scene.dragPan.disable();const lens=view.lens??=loupe(scene,()=>view.lensDots?.()||[]);lens.show(start,p);
        return {move(dx,dy){const at={x:start.x+dx,y:start.y+dy};marker.setLngLat(scene.unproject([at.x,at.y]));lens.show(at,p);},
          end(commit){lens.hide();if(!host.isConnected)return;heldMenu=true;scene.dragPan.enable();if(commit)drop();else marker.setLngLat(p);}};});
      const open=()=>edit({type:menu,index,point:p,show:(at,box)=>showMenu(at,()=>box)});
      el.addEventListener('click',e=>{e.stopPropagation();open();});
      el.addEventListener('contextmenu',e=>{e.preventDefault();e.stopPropagation();if(e.pointerType!=='touch')open();});}
    // Bookmarks as pins on the terrain; a tap opens the same bookmark page as on the flat map.
    const GroundMarker=groundMarkers(scene,gl.Marker);
    let bookmarkLens;
    const renderPins=this.makeBookmarkPins(scene,()=>bookmarkLens??=loupe(scene),GroundMarker);
    view.drawWaypoints=()=>renderPins(this.markups||[]);
    view.restore.push(()=>renderPins([]));
    // The track or saved route being viewed (its page, Show on map): drawn on the terrain, segments split at pauses.
    // Past hikes, faint, under the open route and track.
    view.drawHistory=()=>{const fc=this.history?.fc||{type:'FeatureCollection',features:[]},through=view.throughBridges;
      const data=through||view.inTunnels?{...fc,features:fc.features.map(f=>({...f,geometry:{...f.geometry,coordinates:cut(through?f.geometry.coordinates.map(through):f.geometry.coordinates)}}))}:fc;
      hit('history',data,3);ink.set('history',data.features.map(f=>stroke(f.geometry.coordinates,'#c06942',3,.55)));};
    // The planner's overlays, the same as on the 2D map: each person's color along the route, unmaintained trail dotted,
    // own lines, who is here, suggestions to accept or decline, activity chips. Lines in one source (solid, dashed or
    // dotted), above the route; each card is the planner's own element, so its buttons work here exactly as in 2D.
    // Per group: its cards (rebuilt only when that group's cards changed, so a tap on ✓ is never lost to someone else's
    // update), and the lines of all groups (sent again only when they changed).
    view.overlayMarks=new Map();view.overlayKeys=new Map();
    view.drawOverlay=only=>{const all=this.overlays||new Map(),lines=[...all.values()].flatMap(o=>o?.lines||[]);
      const json=JSON.stringify(lines);if(json!==view.overlayJSON){view.overlayJSON=json;
        const features=[],strokes=[];for(const l of lines){if(!(l.coords?.length>1))continue;
          const paths=cut([l.coords]),width=l.width||5,dash=l.style==='dashed'?[width*2,width*1.6]:l.style==='dotted'?[0,width*2.2]:[];
          strokes.push(stroke(paths,l.color||'#274e3c',width,l.opacity??.95,dash));
          if(l.id)features.push({type:'Feature',properties:{line:l.id},geometry:{type:'MultiLineString',coordinates:paths}});}
        ink.set('overlay',strokes);hit('overlay-hit',{type:'FeatureCollection',features},5);}
      for(const [group,o] of all){if(only&&group!==only)continue;const marks=o?.markers||[],keys=JSON.stringify(marks.map(k=>[k.key??Math.random(),k.lng,k.lat]));
        if(keys===view.overlayKeys.get(group))continue;view.overlayKeys.set(group,keys);
        // A marker that looks the same (same key) is moved, not rebuilt: MapLibre keeps it on the ground beneath its new
        // place, and a tap in progress on it is not lost.
        const old=new Map();for(const m of view.overlayMarks.get(group)||[]){if(m._rcKey==null){m.remove();continue;}const list=old.get(m._rcKey);if(list)list.push(m);else old.set(m._rcKey,[m]);}
        view.overlayMarks.set(group,marks.map(k=>{const reuse=k.key!=null&&old.get(k.key)?.shift();if(reuse){reuse.active=k.active;reuse.setLngLat([k.lng,k.lat]);reuse.getElement().style.zIndex=String(k.z||5);return reuse;}
          const el=k.make();if(!el)return null;
          const Marker=group==='poi'||group==='drawing'?GroundMarker:gl.Marker;
          const m=new Marker({element:el,active:k.active,draggable:!!k.drop,...(group==='route'?{opacityWhenCovered:1}:{})}).setLngLat([k.lng,k.lat]).addTo(scene);
          m.getElement().style.zIndex=String(k.z||5);
          if(k.drop)m.on('dragend',()=>{const at=m.getLngLat();k.drop({lat:at.lat,lng:at.lng});});m._rcKey=k.key;return m;}).filter(Boolean));
        for(const list of old.values())list.forEach(m=>m.remove());}};
    const tags=trailheadTags(scene,GroundMarker,item=>window.dispatchEvent(new CustomEvent('open-detail',{detail:{item,activity:false,fit:false}})));
    view.restore.push(()=>{
      tags.remove();
      for(const markers of view.overlayMarks.values())for(const marker of markers)marker.remove();
      for(const marker of [...(view.anchorPins||[]),...(view.crossPins||[])])marker.remove();
    });
    view.drawTags=()=>tags.set(this.saved?.tags||[],this.viewed?.activity?null:this.viewed?.item);
    view.drawSaved=()=>{const data=this.saved?.fc||{type:'FeatureCollection',features:[]},opacity=this.saved?.opacity??1;
      hit('saved',data,3);
      ink.set('saved',[stroke(data.features.map(f=>f.geometry.coordinates),this.saved?.casing||'#e4f2a4',6,.9*opacity),
        ...data.features.map(f=>stroke([f.geometry.coordinates],f.properties.color,3,opacity))]);
      view.drawTags();};
    view.drawViewed=(fit=false)=>{const o=this.viewed,lines=o?cut(o.lines):[];
      hit('viewed',{type:'MultiLineString',coordinates:lines},5);view.rebuild?.();
      const dark=document.body.classList.contains('dark'),decks=this.isVector(this.base3D)?[]:o?.decks||[];
      // A thin line with a soft dark edge reads as part of the ground; a wide white casing sat on top of it.
      ink.set('viewed',[stroke(lines,'#0d1512',5,.45),stroke(lines,o?.color||'#c06942',3.2,.95),
        ...((o&&!o.activity&&steepnessFor(o.item.points))||[]).map(run=>stroke(cut([run.points.map(p=>[p.lng,p.lat])]),run.color,3.2,.95)),
        stroke(o?.under||[],'#ffffff',11),stroke(o?.under||[],'#1d2b26',6,1,[0,15]),
        stroke(decks,dark?'#151917':'#9aa39a',16),stroke(decks,dark?'#6a6f6c':'#ffffff',12),
        stroke(o?.assumed||[],'#ffffff',2.5,1,[1,8])],o?.activity?HIKE_GHOST:undefined);
      if(fit&&o){let w=180,s=90,e=-180,n=-90;for(const line of o.lines)for(const [x,y] of line){if(x<w)w=x;if(x>e)e=x;if(y<s)s=y;if(y>n)n=y;}
        // Clear of the detail panel (left on desktop, the bottom sheet on phones), like the 2D preview.
        const desk=matchMedia('(min-width: 700px)').matches,bounds=[[w,s],[e,n]],options={padding:{top:90,right:80,left:desk?Math.round((document.getElementById('sidebar')?.getBoundingClientRect().right||420)+36):40,bottom:desk?60:Math.round(innerHeight*.58)+20},...(typeof fit.animate==='boolean'?{duration:fit.animate?400:0}:{}),pitch:scene.getPitch(),bearing:scene.getBearing(),maxZoom:15};
        prefetch(bounds,options);scene.fitBounds(bounds,options);view.holdTrails();}};
    // Where a flight lands, its map tiles are fetched as it starts (into the browser's cache), so they are there or on
    // their way when the camera arrives: the sharp tiles at the zoom it lands on, the coarse ones under them.
    const prefetch=(bounds,options)=>{
      const base=this.base3D;if(this.isVector(base))return;
      const camera=scene.cameraForBounds(bounds,options);if(!camera)return;
      const satellite=isImagery(base),template=satellite?SATELLITE:TOPO,top=satellite?19:16;
      // MapLibre's zoom counts 512-px tiles: the 256-px map tiles are one level finer. The view reaches past the route.
      const [[w,s],[e,n]]=bounds,padX=(e-w)*.25,padY=(n-s)*.25,box=[[w-padX,s-padY],[e+padX,n+padY]];
      let z=Math.min(top,Math.round(camera.zoom)+1),tiles=tilesFor(box,z);
      while(tiles.length>PREFETCH&&z>COARSE){z--;tiles=tilesFor(box,z);}
      const urls=[...tilesFor(box,Math.min(z,COARSE)).map(t=>tileUrl(template,...t)),...tiles.map(t=>tileUrl(template,...t))];
      if(satellite||base==='hybrid')for(const t of tiles)if(t[0]>=12)urls.push(tileUrl(NAIP.tiles[0],...t));
      for(const url of new Set(urls))fetch(url,{priority:'low'}).catch(()=>{});
    };
    // Over the photos the trail lines are held back (invisible) until the coarse ground under the view has loaded and the
    // camera has stopped, then fade in: no trails floating over an empty map. Never longer than HOLD.
    let held=null,holdTimer;
    const releaseTrails=()=>{clearTimeout(holdTimer);scene.off('sourcedata',checkTrails);scene.off('moveend',checkTrails);
      if(!held||this.view3D!==view)return;
      for(const [id,p,value] of held)if(scene.getLayer(id)){scene.setPaintProperty(id,p+'-transition',{duration:FADE_IN,delay:0});scene.setPaintProperty(id,p,value);}
      held=null;};
    const checkTrails=()=>{if(held&&!scene.isMoving()&&scene.getSource('coarse')&&scene.isSourceLoaded('coarse'))releaseTrails();};
    view.holdTrails=()=>{
      if(!isImagery(this.base3D)||this.isVector(this.base3D))return;
      const layers=(scene.getStyle()?.layers||[]).filter(l=>l.id.startsWith('rc-')&&OPACITY[l.type]);if(!layers.length)return;
      if(!held){held=layers.flatMap(l=>OPACITY[l.type].map(p=>[l.id,p,scene.getPaintProperty(l.id,p)]));
        for(const [id,p] of held){scene.setPaintProperty(id,p+'-transition',{duration:0,delay:0});scene.setPaintProperty(id,p,0);}}
      scene.off('sourcedata',checkTrails);scene.off('moveend',checkTrails);scene.on('sourcedata',checkTrails);scene.on('moveend',checkTrails);
      clearTimeout(holdTimer);holdTimer=setTimeout(releaseTrails,HOLD);
      requestAnimationFrame(checkTrails);
    };
    view.redrawGrades=()=>{view.redrawLines();if(this.viewed&&!this.viewed.activity)view.drawViewed();};
    const blend=()=>{if(scene.getLayer('topo-overlay'))scene.setPaintProperty('topo-overlay','raster-opacity',this.base3D==='hybrid'?hybridBlend():0);};
    // Selected segments (app.js selectLegs), highlighted under the route.
    const selected=e=>ink.set('select',(e.detail?.lines||[]).length?[stroke(e.detail.lines,'#f6c945',14,.55)]:[]);
    window.addEventListener('leg-selection',selected);view.restore=(view.restore||[]).concat(()=>window.removeEventListener('leg-selection',selected));
    const ready=()=>{if(view.loaded||this.view3D!==view)return;view.loaded=true;if(view.dark!==document.body.classList.contains('dark')){setTimeout(()=>{if(this.view3D===view){this.exit3D();this.toggle3D(this.base3D);}});return;}if(this.mapboxToken&&!scene.getSource('mapbox'))this.setMapboxToken(this.mapboxToken);if(this.base3D!==base)this.setBase(this.base3D);else blend();view.restore.push(installSceneContours(scene,gl));scene.addLayer(ink);view.holdTrails();this.applySeason(true);warmView();riseWhenReady();window.dispatchEvent(new CustomEvent('terrain-scene',{detail:scene}));view.redraw();view.drawWaypoints();view.drawViewed(this.fitViewed);this.fitViewed=false;view.drawHistory();view.drawSaved();view.drawOverlay();};scene.once('style.load',ready);scene.once('load',ready);if(scene.isStyleLoaded())ready();
    // Back from "No server": tiles from this server that failed while it was down are asked for again (MapLibre keeps
    // a failed tile failed until the view moves, so the gaps stayed and Retry seemed to do nothing).
    const refetch=()=>{if(this.view3D!==view)return;
      for(const [id,source] of Object.entries(scene.getStyle()?.sources||{})){
        const urls=[...(source.tiles||[]),source.url||''];
        if(urls.some(u=>u.startsWith('rcdem:')||u.startsWith(location.origin)||u.startsWith('/')))try{scene.refreshTiles(id);}catch{}}};
    window.addEventListener('server-recovered',refetch);view.restore=(view.restore||[]).concat(()=>window.removeEventListener('server-recovered',refetch));
    window.addEventListener('hybridblend',blend);const cleanupBlend=()=>window.removeEventListener('hybridblend',blend);view.restore=(view.restore||[]).concat(cleanupBlend);window.addEventListener('routechange',view.redraw);window.addEventListener('crossingschange',view.redrawLines);window.addEventListener('steepnesschange',view.redrawGrades);
    // The elevation profile's cursor, on the 3D route too.
    const follow=e=>{if(!e.detail){view.profileDot?.remove();view.profileDot=null;return;}if(!view.profileDot){const dot=document.createElement('div');dot.className='terrain-3d-profile-dot';view.profileDot=new gl.Marker({element:dot});}view.profileDot.setLngLat([e.detail.lng,e.detail.lat]).addTo(scene);
      const p=scene.project([e.detail.lng,e.detail.lat]),c=scene.getContainer();if(p.x<60||p.y<80||p.x>c.clientWidth-60||p.y>c.clientHeight-60)scene.easeTo({center:[e.detail.lng,e.detail.lat],duration:300});};
    window.addEventListener('profilecursor',follow);view.restore=(view.restore||[]).concat(()=>{window.removeEventListener('profilecursor',follow);view.profileDot?.remove();});
    // ---- Editing in 3D: the same taps, point drags and line bends as the 2D map (app.js does the routing) ----
    const edit=detail=>window.dispatchEvent(new CustomEvent('route-edit-3d',{detail}));
    const editing=()=>document.body.dataset.editing==='1',busy=()=>document.body.dataset.routing==='1',onMarker=e=>!!e.originalEvent?.target?.closest?.('.maplibregl-marker');
    // Tap a route or past hike for its details while browsing.
    const tapDetail=e=>{if(editing()||document.body.dataset.page==='plan'||document.querySelector('.placing-tool'))return false;const b=[[e.point.x-12,e.point.y-12],[e.point.x+12,e.point.y+12]],layers=['viewed','saved','history'].filter(id=>scene.getLayer(id));if(!layers.length)return false;
      const found=scene.queryRenderedFeatures(b,{layers}),f=found.find(x=>x.layer.id==='viewed')||found[0];if(!f)return false;
      if(f.layer.id==='viewed'){const v=this.viewed;if(!v?.item)return false;window.dispatchEvent(new CustomEvent('open-detail',{detail:{item:v.item,activity:v.activity,fit:false}}));return true;}
      const activity=f.layer.id==='history',item=(activity?this.history:this.saved)?.items[f.properties.i];if(item)window.dispatchEvent(new CustomEvent('open-detail',{detail:{item,activity,fit:false}}));return !!item;};
    // The route cursor over a route or hike that a click would open; the grabbing hand while the map is dragged; a drag
    // that starts on one never opens it.
    let dragEnd=0,hoverQueued=false,quiet=0;const canvas=scene.getCanvas();
    // Moving the 3D view yourself stops the map following your position (the 2D map would pull 3D back on the next fix).
    scene.on('movestart',e=>{if(e.originalEvent)window.dispatchEvent(new Event('map-focus'));});
    scene.on('dragstart',()=>{canvas.style.cursor='';});scene.on('dragend',()=>{dragEnd=Date.now();});
    scene.on('mousemove',e=>{if(hoverQueued||scene.isMoving())return;hoverQueued=true;requestAnimationFrame(()=>{hoverQueued=false;if(this.view3D!==view)return;
      const open=!editing()&&document.body.dataset.page!=='plan'&&!document.querySelector('.placing-tool'),layers=open?['viewed','saved','history'].filter(id=>scene.getLayer(id)):[];
      const over=layers.length&&scene.queryRenderedFeatures([[e.point.x-8,e.point.y-8],[e.point.x+8,e.point.y+8]],{layers}).length;if(!over&&Date.now()-quiet>300)quiet=0;canvas.style.cursor=over&&!quiet?'var(--route-cursor)':'';});});
    scene.on('click',e=>{if(orbitModifier(e.originalEvent)||onMarker(e)||heldRecently()||heldMenu||Date.now()-dragEnd<300)return;
      if(dismissMenu||view.menu?.isOpen()){view.menu?.remove();view.menu=null;return;}if(!window.dispatchEvent(new Event('dismiss-map-popover',{cancelable:true})))return;
      if(editing()&&busy())return this.toast('Calculating walking route. Try again shortly.');
      if(!editing()&&!document.querySelector('.placing-tool')){const id=lineAt(e);if(id&&openLine(e,id,true))return;}
      if(tapDetail(e)){quiet=Date.now();canvas.style.cursor='';return;}
      if(!editing()&&!document.querySelector('.placing-tool')){const poi=poiAt(scene,e.point.x,e.point.y);if(poi)return pointMenu({lat:poi.lat,lng:poi.lng},poi);}
      if(document.body.dataset.editMode!=='checkpoint'&&scene.getLayer('route-hit')&&editing()&&scene.queryRenderedFeatures(e.point,{layers:['route-hit']}).length)return;edit({type:'tap',point:{lat:e.lngLat.lat,lng:e.lngLat.lng}});});
    const me=e=>{if(!e.detail){view.me?.remove();view.me=null;return;}if(!view.me){const dot=document.createElement('div');dot.className='terrain-3d-me';view.me=new gl.Marker({element:dot});}view.me.setLngLat([e.detail.lng,e.detail.lat]).addTo(scene);};
    window.addEventListener('myposition',me);if(this.lastPosition)me({detail:this.lastPosition});
    view.restore=(view.restore||[]).concat(()=>{window.removeEventListener('myposition',me);view.me?.remove();});
    let bend=null,pointerId;
    host.addEventListener('pointerdown',e=>{if(e.isPrimary)pointerId=e.pointerId;},true);
    const startBend=(e,pt,touchId=null)=>{if(pointerId==null||bend||dismissMenu||!editing()||busy()||document.body.dataset.editMode==='checkpoint'||onMarker(e))return;const leg=e.features?.[0]?.properties?.leg;const r=displayedRouting(this.getDoc());if(!Number.isInteger(leg)||!r?.anchors[leg+1])return;e.preventDefault();bend={leg,selection:legSelection(r,[leg]),pointerId,touchId,x:pt.x,y:pt.y,at:e.lngLat,moved:false,last:null};host.classList.add('bending');};
    scene.on('mousedown','route-hit',e=>{if(orbitModifier(e.originalEvent)||e.originalEvent.button)return;startBend(e,e.point);});
    scene.on('touchstart','route-hit',e=>{if(e.points?.length===1)startBend(e,e.point,e.originalEvent.touches[0].identifier);});
    view.restore.push(this.installMapDrawing(scene,()=>view.loaded&&!dismissMenu&&!view.menu?.isOpen(),points=>ink.set('trace',[stroke([points.map(p=>[p.lng,p.lat])],this.getDoc().color||'#274e3c',4,1,[2,6])])));
    const bendMove=e=>{if(!bend||(bend.touchId!==null)!==(e.type==='touchmove'))return;
      if(e.type==='touchmove'&&(e.points.length!==1||e.originalEvent.touches[0].identifier!==bend.touchId))return;
      if(!bend.selection.current(displayedRouting(this.getDoc())))return clearBend();if(!bend.moved&&Math.hypot(e.point.x-bend.x,e.point.y-bend.y)<6)return;bend.moved=true;bend.last=e.lngLat;const a=bend.selection.routing.anchors[bend.leg],b=bend.selection.routing.anchors[bend.leg+1];
      const coords=[[a.lng,a.lat],[e.lngLat.lng,e.lngLat.lat],[b.lng,b.lat]];ink.set('bend',[stroke([coords],'#173e36',3,1,[6,6])]);};
    const clearBend=()=>{bend=null;host.classList.remove('bending');ink.set('bend',[]);};
    const bendEnd=e=>{if(e.pointerId===pointerId)pointerId=null;if(!bend||e.pointerId!==bend.pointerId)return;
      const b=bend;clearBend();const inside=e.type==='pointerup'&&b.selection.current(displayedRouting(this.getDoc()))&&host.contains(document.elementFromPoint(e.clientX,e.clientY));
      if(inside&&b.moved&&b.last){heldMenu=true;edit({type:'bend',index:b.leg,point:{lat:b.last.lat,lng:b.last.lng}});}
      // A tap selects the segment for the shared action bar.
      else if(inside&&!b.moved&&b.at){heldMenu=true;edit({type:'leg-select',index:b.leg,point:{lat:b.at.lat,lng:b.at.lng}});}};
    scene.on('mousemove',bendMove);scene.on('touchmove',bendMove);
    window.addEventListener('pointerup',bendEnd,true);window.addEventListener('pointercancel',bendEnd,true);
    view.restore.push(()=>{window.removeEventListener('pointerup',bendEnd,true);window.removeEventListener('pointercancel',bendEnd,true);});
    scene.on('touchstart',e=>{if(bend&&e.points.length>1)clearBend();});
    scene.on('mouseenter','route-hit',()=>host.classList.add('over-line'));scene.on('mouseleave','route-hit',()=>host.classList.remove('over-line'));
    // Tiles cancelled by a fast pan are not failures, and a terrain tile that fails quietly keeps its coarser ground.
    // Only real, repeated failures are told, once the view has rested a couple of seconds; the server check goes with them.
    const flatGround=()=>{const terrain=scene.terrain,c=scene.getCanvas();if(!terrain)return false;let none=0,n=0;
      // Twelve points over the lower part of the view (the upper part may be sky).
      for(let i=1;i<=4;i++)for(let j=1;j<=3;j++)try{const p=scene.unproject([c.clientWidth*i/5,c.clientHeight*(.4+.15*j)]);n++;if(!terrain.getElevationForLngLat(p,scene.transform.tileZoom))none++;}catch{}
      return n>0&&none>=n/2;};
    let lastError=0,failures=[],judging=null,moved=0,retried=false;scene.on('move',()=>{moved=Date.now();});
    const judge=()=>{judging=null;if(this.view3D!==view)return;
      if(scene.isMoving()||Date.now()-moved<2000){judging=setTimeout(judge,2000);return;}
      const now=Date.now();if(!retried)failures=failures.filter(f=>now-f.at<20000);if(failures.length<3||now-lastError<20000)return;
      // Safari reports a fast pan's cancelled loads as plain network errors: retry the errored sources once, and tell only what is still missing.
      if(!retried){retried=Date.now();for(const id of new Set(failures.map(f=>f.id)))try{scene.refreshTiles(id);}catch{}judging=setTimeout(judge,4000);return;}
      // Still loading is not failing: keep waiting while tiles arrive, and tell only if the view is still incomplete 20 s after the retry.
      if(scene.areTilesLoaded()){retried=false;failures=[];return;}
      if(now-retried<20000){judging=setTimeout(judge,2000);return;}
      retried=false;
      failures=[];lastError=now;window.dispatchEvent(new Event('server-check'));
      // Told only when the mountains themselves are missing: most of the ground in view has no heights at any detail
      // (MapLibre draws a coarser parent while one exists, and reads 0 where there is none). A missing label or
      // imagery tile, or ground still on its coarse stand-in, is not worth a message.
      if(!flatGround())return;
      this.toast(navigator.onLine===false?'Offline 3D uses downloaded tiles.':'Some 3D tiles couldn’t load.');};
    scene.on('error',e=>{if(!e.tile||e.error?.name==='AbortError'||e.error?.rcQuiet)return;failures.push({at:Date.now(),id:e.sourceId});judging??=setTimeout(judge,2000);});
    view.restore.push(()=>clearTimeout(judging));
    // Only for this view: removing a 3D map (e.g. when switching basemaps) also releases its context.
    scene.getCanvas().addEventListener('webglcontextlost',()=>{if(this.view3D!==view)return;this.toast('3D paused. Showing 2D map.');this.exit3D();});
    // Start with the credits folded into their (i) button so they never cover the map controls.
    scene.once('load',()=>host.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'));
    // How to move in 3D is a tip (tips.js), shown only after taps that do nothing.
  }
  // {lines:[[[lng,lat],…],…], color} for the item being viewed, or null. Drawn now if 3D is open (and framed when new).
  setSaved(o){this.saved=o;if(this.view3D?.loaded)this.view3D.drawSaved();}
  // One group of planner overlays (lines and card makers, see drawOverlay); null clears it.
  setOverlay(group,o){(this.overlays??=new Map()).set(group,o);if(this.view3D?.loaded)this.view3D.drawOverlay(group);}
  setHistory(o){this.history=o;if(this.view3D?.loaded)this.view3D.drawHistory();}
  /** What lies over the base map for the chosen imagery date, under the route: {tiles} (a tile URL: Recent), {snow} (a
   *  Hike Season window: the usual snow, painted on the photos or the map, snow.js), or null for the base alone.
   *  It fades over 300 ms either way, so the place stays in view while the imagery changes. */
  setSeason(o){if(JSON.stringify(o)===JSON.stringify(this.season??null))return;this.season=o;this.applySeason();}
  /** The sun slider is on: snow is drawn without light of its own, for the slider's sun to light. */
  setSunlit(on){if(!!this.sunlit===on)return;this.sunlit=on;const source=this.season?.snow&&this.view3D?.loaded&&this.view3D.scene.getSource('season');source?.setTiles?.([snowTiles(this.season.snow,on,this.snowGround())]);}
  snowGround(){return snowOn(isImagery(this.base3D)?'photo':this.isVector(this.base3D)?'map':'paper',document.body.classList.contains('dark'));}
  applySeason(fresh=false){const scene=this.view3D?.loaded&&this.view3D.scene;if(!scene)return;
    const ids=['season'],here=()=>ids.filter(id=>scene.getLayer(id)),kind=JSON.stringify([this.season??null,this.season?.snow&&this.snowGround()]);
    const gone=()=>{for(const id of ids){if(scene.getLayer(id))scene.removeLayer(id);if(scene.getSource(id))scene.removeSource(id);}};
    clearTimeout(this.seasonFade);if(fresh)this.seasonKind=null;
    if(!this.season){if(here().length){for(const id of here())scene.setPaintProperty(id,'raster-opacity',0);this.seasonFade=setTimeout(gone,320);}this.seasonKind=null;return;}
    if(this.seasonKind===kind&&here().length){for(const id of here())scene.setPaintProperty(id,'raster-opacity',1);return;}
    gone();this.seasonKind=kind;
    // Over the base map's ground and under its lines, labels and the route; on the raster maps, under the topo blend.
    // Snow on a vector map goes under its lakes too.
    const layers=scene.getStyle().layers,before=this.isVector(this.base3D)?layers.find(l=>this.season.snow&&l['source-layer']==='water'||l.type==='line'||l.type==='symbol'||l.type==='custom')?.id:'topo-overlay';
    const add=(id,source)=>{scene.addSource(id,{type:'raster',tileSize:256,...source});scene.addLayer({id,type:'raster',source:id,paint:{'raster-opacity':0,'raster-opacity-transition':{duration:300},'raster-fade-duration':200,'raster-resampling':'linear'}},before);};
    if(this.season.snow){
      installSnow(this.view3D.gl);add('season',{tiles:[snowTiles(this.season.snow,!!this.sunlit,this.snowGround())],minzoom:SNOW_ZOOM[0],maxzoom:SNOW_ZOOM[1],attribution:SNOW_CREDIT});
    }else add('season',{tiles:[this.season.tiles],minzoom:8,maxzoom:14,attribution:'Sentinel-2: Copernicus (ESA) via Microsoft Planetary Computer'});
    requestAnimationFrame(()=>{for(const id of here())scene.setPaintProperty(id,'raster-opacity',1);});}
  /** Asks again for snow tiles that failed. */
  retrySeason(){try{this.view3D?.scene?.getSource?.('season')&&this.view3D.scene.refreshTiles('season');}catch{}}
  setViewed(o,fit=true){if(o?.key!==this.viewed?.key||typeof fit==='object')this.fitViewed=!!o&&fit;this.viewed=o;if(this.view3D?.loaded){this.view3D.drawViewed(this.fitViewed);this.view3D.drawTags();this.fitViewed=false;}}
  setMarkups(list){this.markups=list;this.view3D?.loaded&&this.view3D.drawWaypoints?.();}
  // A tool that works only in 2D: the camera tilts down to straight overhead while the mountains settle flat, the 3D
  // view fades into the flat map and the 3D button pulses once, so the switch is seen rather than told.
  settleTo2D(){
    const view=this.view3D,scene=view?.scene,button=document.getElementById('view-3d');
    const pulse=()=>{if(!button)return;button.classList.remove('view-pulse');void button.offsetWidth;button.classList.add('view-pulse');};
    if(!scene||!view.loaded||matchMedia('(prefers-reduced-motion: reduce)').matches){this.exit3D();pulse();return;}
    if(view.settling)return;view.settling=true;
    const terrain=scene.terrain,from=terrain?.exaggeration??1,start=performance.now(),TILT=380,FADE=160;
    try{scene.stop();scene.easeTo({pitch:0,duration:TILT,easing:t=>1-(1-t)**3});}catch{}
    const step=now=>{if(this.view3D!==view)return;const k=Math.min(1,(now-start)/TILT);
      try{if(terrain){terrain.exaggeration=Math.max(.001,from*(1-k)**2);scene.triggerRepaint();}}catch{}
      if(k<1)return requestAnimationFrame(step);
      view.host.style.transition=`opacity ${FADE}ms ease-out`;view.host.style.opacity='0';
      setTimeout(()=>{if(this.view3D===view){this.exit3D();pulse();}},FADE);};
    requestAnimationFrame(step);
  }
  exit3D(){
    const view=this.view3D;if(!view)return;this.view3D=null;window.dispatchEvent(new Event('terrain-scene'));window.dispatchEvent(new CustomEvent('view3d',{detail:null}));
    const flat=document.getElementById('map');
    if(view.scene){// During a follow animation the flat map already holds the destination.
      const c=view.follow?this.map.getCenter():view.scene.getCenter(),zoom=view.follow?this.map.getZoom()-1:view.scene.getZoom();
      this.camera3D={pitch:view.scene.getPitch(),bearing:view.scene.getBearing(),center:[c.lng,c.lat],zoom};if(!view.follow)this.map.setView([c.lat,c.lng],Math.min(19,zoom+1),{animate:false});
      const f=this.map.getCenter();this.camera3D.flat={lat:f.lat,lng:f.lng,zoom:this.map.getZoom()};}
    view.menu?.remove();view.restore?.forEach(f=>f());this.map._ml?.jumpTo({bearing:this.camera3D?.bearing??0});view.cleanup?.();view.pins.forEach(m=>m.remove());try{view.scene?.remove();}catch{}view.host.remove();
    flat.style.visibility='';document.body.classList.remove('is-3d');this.map.invalidateSize();
    document.getElementById('view-3d')?.setAttribute('aria-pressed','false');document.getElementById('view-3d')?.setAttribute('aria-label','Show 3D terrain');
  }
}
