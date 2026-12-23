import {elevationAt} from '/dem.js';
// The flat map is MapLibre behind a Leaflet-shaped API (lmap.js); it must load before the modules that use L.
import {availability,installControlHints,installToast,onNextFrame} from './control-state.js';
import {say,touchDevice} from './device.js';
import {ask,askDelete} from '/ask.js';
import '/lmap.js';
import {backgroundPresentation,backgroundRouteEntries,editingRoute,routeStyle,routeTheme,sameRoute,trailheadTags} from './route-display.js';
import {nativeRouteId} from './nav.js';
import {defaultPace} from './pace.js';
import {paceProfiles,routeEffort,routeSchedule} from './schedule.js';
import {drawSchedule,waypointForecasts} from './schedule-editor.js';
import {installTemperature} from './temperature.js';
import {installSeason} from './season.js';
import {installSun} from './sun-dial.js';
import '/keyboard.js';
import {holdMapPoint} from '/gestures.js';
import {loupe} from '/loupe.js';
import {gpxPoint} from '/interchange.js';
import {distance,trackSegments,trackDistance,clipPauses,recordingParts,WalkedTrack,measureWalk,simplifyLine,laneRuns,hikeGroups,smoothTrack} from '/geo.js';
import {pauseStart,resumeEnd,groupMayResume,insertInterval} from '/live-group-core.js';
import {installLiveGroup} from '/live-group.js';
// A hike as drawn: each recorded stretch without GPS spikes and zigzags (geo.js smoothTrack; the data is unchanged).
const drawnSegments=item=>trackSegments(item.points,item.pauses).map(s=>smoothTrack(s));
import {installTools} from '/tools.js';
import {mergeRoute,diff,joinLine,stretchKey,heldStretch,heldAnchors,MERGED,proposalSections,sectionStatus,applySection,waypointSuggestions,waypointStatus,applyWaypoint} from '/route-merge.js';
import {routeStrokeWidth,waypointId,ONE_WAY_LIMIT,viaWaypoints,deleteLegs,deleteKeepsShape,adjacentLegs,legSelection,displayedRouting,routingOf,flatten,outAndBackPath,routePath,canonical,unswap,swapIn,editTarget,stillTarget,ownCopyLines,unshare,calculate,splitLeg,insertRoutePoint,removeAnchor,suggestName,editableState,hasUnsavedChanges,plannerSaveState,metres,nearShare} from '/route-edit.js';
import {heldRecently,suppressHoldClick} from '/hold.js';
import {stuck,plannerHints,firstTimeTip} from '/tips.js';
import {assumedLines,recordedSegments} from '/bridge.js';
import {contentList,listDate,waypointCount} from '/content-list.js';
import {distanceParts,formatDistance,formatLength,formatMinutes,showPace,formatElevation,units,syncAccountUnits} from '/units.js';
import {permitsAccordion,permitPoints,permitQuery,tripOf} from '/permits.js';
import {monitorServer,serverFetch,googleSignIn} from '/reachability.js';
import {installShell,pointForecast,poiForecast} from '/shell.js';
import {login,storageKey,plannerHandoff,restoreDraft,rememberLogin,offlineDatabase,startingMapView,shouldLocateOnLaunch} from '/account.js';
import {installPacks} from '/packs.js';
import {refreshCrossings,crossingsFor,stretch,crossingLabel,crossingTag,crossingsOfSegments,underPaths,drawUnder,deckPaths,throughPassages,coverBridges,coveredUnder} from '/crossings.js';
import {refreshSteepness,steepnessFor,steepnessOn,setSteepness,BANDS} from '/steepness.js';
import {installRecGov,recgovCard} from '/recgov.js';
import {installWater} from '/water.js';
const $ = id => document.getElementById(id);
const viewKey=storageKey('route-crafter-view'),view3DKey=storageKey('route-crafter-view-3d');
function readView(key){try{return JSON.parse(localStorage.getItem(key));}catch{return null;}}
const {view:savedView,camera:initialCamera}=startingMapView(readView(viewKey),readView(view3DKey));
const linkedRoute=new URLSearchParams(location.search).get('route');
const initialHash=location.hash;
const map=L.map('map',{zoomControl:false,doubleClickZoom:false,...(savedView||{center:[37.745,-119.578],zoom:13})});
if(savedView||linkedRoute||initialHash)$('map-location').textContent='';
const connection=monitorServer(()=>{
  for(const scene of [map._ml,tools?.getScene3D()]){
    for(const [id,source] of Object.entries(scene?.getStyle()?.sources||{})){
      if(['vector','raster','raster-dem'].includes(source.type))scene.refreshTiles(id);
    }
  }
  if(!identityOk)connectIdentity().catch(()=>{});
});
map._ml.on('error',e=>{if(e.tile)connection.suspect();});
// The 3D camera (place, zoom, tilt and heading) while 3D is open; cleared when you go back to 2D.
window.addEventListener('view3d',e=>{try{e.detail?localStorage.setItem(view3DKey,JSON.stringify(e.detail)):localStorage.removeItem(view3DKey);}catch{}});
let viewTimer;map.on('moveend',()=>{clearTimeout(viewTimer);viewTimer=setTimeout(()=>{const c=map.getCenter();try{localStorage.setItem(viewKey,JSON.stringify({lat:+c.lat.toFixed(5),lng:+c.lng.toFixed(5),zoom:map.getZoom(),bearing:map._ml.getBearing()}));}catch{}},500);});
// The place label names where it was set (search, locate, start view); once the map is 25 km away it no longer applies.
{const label=$('map-location');let at=map.getCenter();new MutationObserver(()=>{at=label.textContent?map.getCenter():null;}).observe(label,{childList:true,characterData:true,subtree:true});map.on('moveend',()=>{if(at&&map.distance(at,map.getCenter())>25000)label.textContent='';});}
let scaleBar;const syncScale=()=>{scaleBar?.remove();const metric=units()==='metric';scaleBar=L.control.scale({imperial:!metric,metric}).addTo(map);};try{syncScale();}catch{L.control.scale().addTo(map);}window.addEventListener('unitschange',()=>{try{syncScale();}catch{}});
// NAIP covers the lower 48 states; requests stop at its edge so nothing is fetched for the rest of the world.
const NAIP_BOUNDS=[[24.3,-125],[49.5,-66.8]];
function naipLayer(){return L.tileLayer('/api/imagery-tile/{z}/{x}/{y}.webp',{darkable:false,minZoom:12,maxNativeZoom:18,maxZoom:19,bounds:NAIP_BOUNDS,attribution:'Aerial: <a href="https://naip-usdaonline.hub.arcgis.com/">USDA NAIP</a> (public domain) via <a href="https://planetarycomputer.microsoft.com/dataset/naip">Microsoft Planetary Computer</a>'});}
// Mapbox Satellite (Static Tiles API, 512 px tiles) when the server has a Mapbox token. Added after sign-in.
function mapboxLayer(token){return L.tileLayer(`https://api.mapbox.com/styles/v1/mapbox/satellite-v9/tiles/512/{z}/{x}/{y}{r}?access_token=${encodeURIComponent(token)}`,{darkable:false,tileSize:512,zoomOffset:-1,maxZoom:20,attribution:'© <a href="https://www.mapbox.com/about/maps/">Mapbox</a> © <a href="https://www.maxar.com/">Maxar</a> <a href="https://www.mapbox.com/map-feedback/">Improve this map</a>'});}
// Topo and Terrain: vector basemaps from the server (OpenStreetMap tiles, lidar relief and contours) once the server
// says they are available; until then, and on servers without them, the USGS raster maps.
let vectorBasemaps=false;const vectorKey='route-crafter-vector-basemap';
const vectorLayer=kind=>L.styleLayers(async()=>{const {vectorBasemap,trailOutline}=await import('/basemap.js'),outline=await trailOutline(),v=vectorBasemap(kind,{gl:L.gl,dem:'relief-dem',outline,dark:document.body.classList.contains('dark')});
  return {sources:{'relief-dem':{type:'raster-dem',tiles:[location.origin+'/api/terrain-tile/{z}/{x}/{y}.png?v=2'],tileSize:256,maxzoom:15,encoding:'terrarium'},...v.sources},layers:v.layers};});
// The trail layer over the satellite photos (every trail once; the vector maps draw it themselves, see basemap.js).
// Above the photos (tile pane, 200), under analysis layers (300) and routes.
const trailOverlayLayer=()=>L.styleLayers(async()=>{const {trailOverlay}=await import('/basemap.js');return trailOverlay({dark:true});},{z:250});
function useVectorBasemaps(on){if(vectorBasemaps===on)return;vectorBasemaps=on;
  for(const kind of ['topo','terrain']){layers[kind].clearLayers();for(const l of on?[vectorLayer(kind)]:rasterMaps[kind])layers[kind].addLayer(l);}}
const layers={
  // Terrain: USGS shaded relief with the topo map faintly over it (the 3D view draws the vector Terrain basemap).
  terrain:L.layerGroup([L.tileLayer('https://basemap.nationalmap.gov/arcgis/rest/services/USGSShadedReliefOnly/MapServer/tile/{z}/{y}/{x}',{maxNativeZoom:16,maxZoom:19,attribution:'Relief: USGS The National Map'}),L.tileLayer('https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}',{maxNativeZoom:16,maxZoom:19,opacity:.45})]),
  topo:L.layerGroup([L.tileLayer('https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}',{maxNativeZoom:16,maxZoom:19,attribution:'Topo: <a href="https://www.usgs.gov/programs/national-geospatial-program/national-map">USGS The National Map</a> (public domain)'})]),
  // Satellite = Esri's global imagery with USDA NAIP aerial photos (~0.6 m, true colour, lower 48 states, from zoom 12)
  // over it, fetched and cached by your server. Outside NAIP coverage its tiles are transparent and Esri shows.
  satellite:L.layerGroup([L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',{darkable:false,maxZoom:19,attribution:'Tiles © Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community'}),naipLayer(),trailOverlayLayer()]),
  street:L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'}),
  hybrid:L.layerGroup([L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',{darkable:false,maxZoom:19,attribution:'Imagery © Esri, Maxar, Earthstar Geographics'}),naipLayer(),// Hybrid = satellite with the USGS topo map blended over it; the Layers menu slider sets how much topo shows
  // (style: .hybrid-topo, opacity from --hybrid-topo).
  L.tileLayer('https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}',{darkable:false,maxNativeZoom:16,maxZoom:19,className:'hybrid-topo',attribution:'Topo: USGS The National Map'}),trailOverlayLayer()])
};
const rasterMaps={topo:layers.topo.getLayers(),terrain:layers.terrain.getLayers()};
try{useVectorBasemaps(localStorage.getItem(vectorKey)==='1');}catch{}
let layer=Object.hasOwn(layers,initialCamera?.base)?initialCamera.base:'topo';layers[layer].addTo(map);document.body.dataset.base=layer;
// Dark appearance: the vector maps redraw in their dark palette, paper raster maps invert, photos stay as they are.
function mapTheme(){const dark=document.body.classList.contains('dark');map.setDarkTiles(dark);try{map._ml.setPaintProperty('rc-background','background-color',dark?'#1b1f1c':'#eef0ea');}catch{/* style still loading: the load handler repeats this */}
  if(vectorBasemaps&&mapTheme.dark!==undefined&&mapTheme.dark!==dark)for(const kind of ['topo','terrain']){layers[kind].clearLayers();layers[kind].addLayer(vectorLayer(kind));}mapTheme.dark=dark;}
window.addEventListener('themechange',mapTheme);
// Contours are drawn in feet or metres: a units change rebuilds the vector maps.
window.addEventListener('unitschange',()=>{if(vectorBasemaps)for(const kind of ['topo','terrain']){layers[kind].clearLayers();layers[kind].addLayer(vectorLayer(kind));}});map._ml.once('load',mapTheme);mapTheme();
let doc={name:'Untitled adventure',points:[],checkpoints:[]},mode='draw',routes=[],activities=[],watch=null,recording=null,viewedActivity=null,routingBusy=false,currentTab='plan',tools,temperature,history=[],future=[],editSeq=0;
let freeHike=false,seasonImagery=null,sunDial=null;
function recordingRoute(followedId){
  if(followedId){
    const follows=r=>nativeRouteId(r)===followedId&&r.points?.length>1;
    const saved=routes.find(follows)||sharedRoutes.find(follows);
    if(saved)return saved;
  }
  if(recording)return recording.routeId?(routes.find(r=>r.id===recording.routeId)||(doc.id===recording.routeId?doc:null)):null;
  return !freeHike&&doc.points.length>1?doc:null;
}

// Undo restores the state before each edit (anchor add/drag, checkpoints, reverse, re-snap).
// A new route names itself from the trails it follows (Mist Trail & John Muir Trail Loop) until you type a name.
// It runs on every render, so Undo, Clear, Out & Back and point removal keep it current; the draft remembers which name
// was automatic (doc.autoName), so a reload does not mistake it for a typed one.
let autoNamed='';
function autoName(){const field=$('route-name'),now=field.value.trim();if(doc._editing||doc.canSuggest)return;/* your own line never renames the route */if(now&&now!=='Untitled adventure'&&now!==autoNamed)return;
  const name=suggestName(doc)||(autoNamed&&now===autoNamed?'Untitled adventure':'');if(!name||name===now)return;
  field.value=doc.name=name;autoNamed=doc.autoName=name==='Untitled adventure'?'':name;persistSoon();}
// Undo steps back through `history`; Redo forward through `future`, which any new edit clears.
function remember(){history.push(editableState(doc));if(history.length>30)history.shift();future=[];editSeq++;}
// The saved version the open route is compared with: the one last seen on the server (a route shared with you, or
// one another person's save just updated, is never in your own list), else your library's copy.
const proposalFields=['points','checkpoints','routing'];
const savedCopy=()=>doc.id?getSyncBase(doc)||routes.find(r=>r.id===doc.id):null;
let comparedDoc=null,comparedDirty=false;
const compareSaveSoon=onNextFrame(()=>paintSave(true));
const shortSaveLabels={'Finalize draft':'Finalize','Send suggestion':'Send','Suggestion sent':'Sent'};
function paintSave(compareNow=false){
  const points=(doc._editing?doc._main?.points:doc.points)?.length||0,name=$('route-name').value,b=$('save');
  const sent=doc.canSuggest&&sentSuggestion?.get(doc);
  const draft=doc.draft&&!doc.grantId,changed=!doc.updatedAt||editSeq!==cleanSeq;
  let dirty=changed&&Number.isInteger(sent);
  if(changed&&!dirty&&!draft&&points>=2){
    if(compareNow===true){
      comparedDirty=hasUnsavedChanges({...canonical(doc),name:name.trim()},savedCopy(),doc.canSuggest?proposalFields:undefined);
      comparedDoc=doc;
    }else compareSaveSoon();
    dirty=comparedDoc===doc&&comparedDirty;
  }else comparedDoc=null;
  const state=plannerSaveState({points,name,dirty,
    saving:finishingRoutes.has(doc),removing:removing.has(doc.id),routing:routingBusy,draft,
    suggest:doc.canSuggest,sent:sent===editSeq});
  availability(b,state.reason,state.label);b.classList.toggle('pending',!state.reason);
  b.querySelector('b').textContent=state.label;b.dataset.shortLabel=shortSaveLabels[state.label]||state.label;
  b.setAttribute('aria-label',state.label);if(state.reason)b.title=state.label+' — '+b.title;
  return !state.reason;
}
window.addEventListener('librarychange',paintSave);
// Ask before any action that would replace a draft holding unsaved work.
function canReplaceDraft(){return (doc.canSuggest&&sentSuggestion?.get(doc)===editSeq)||!hasUnsavedChanges({...canonical(doc),name:$('route-name').value},savedCopy());}
function confirmReplace(title,confirm){return canReplaceDraft()||ask({title,message:'Your current route has unsaved changes that will be lost.',confirm});}
function loadDoc(value){if(autoTimer&&writes.has(doc.id)){clearTimeout(autoTimer);autosave();}doc=value;history=[];future=[];editSeq++;$('route-name').value=doc.name;autoNamed=typeof doc.autoName==='string'?doc.autoName:'';}
// The two maps share a selection and its actions.
let selected=null;
const selection=L.featureGroup().addTo(map);
const legModeOf=leg=>leg.mode==='snap'?'snap':leg.points.length>2?'trace':'point';
function drawSelection(){selection.clearLayers();const lines=selected?selected.legs.map(i=>selected.routing.legs[i]?.points.map(p=>[p.lng,p.lat])).filter(Boolean):[];
  for(const l of lines)L.polyline(l.map(([lng,lat])=>[lat,lng]),{color:'#f6c945',weight:16,opacity:.55,interactive:false,lineCap:'round'}).addTo(selection);
  window.dispatchEvent(new CustomEvent('leg-selection',{detail:{lines}}));}
function selectLegs(legs,anchor=null){const r=displayedRouting(doc);legs=[...new Set(legs)].filter(i=>r?.legs[i]);if(!legs.length)return clearSelection();
  selected={...legSelection(r,legs),anchor};
  $('segment-actions').querySelector('[data-leg="delete"]').hidden=anchor!==null?singleImportedLeg():deleteKeepsShape(r,legs);
  $('segment-actions').hidden=false;
  for(const button of $('segment-actions').querySelectorAll('[data-leg="snap"],[data-leg="point"]')){
    button.setAttribute('aria-pressed',String(legs.every(i=>legModeOf(r.legs[i])===button.dataset.leg)));
  }
  drawSelection();}
window.addEventListener('terrain-scene',e=>{if(e.detail&&selected)drawSelection();});
function clearSelection(){if(!selected)return;selected=null;$('segment-actions').hidden=true;drawSelection();}
$('segment-actions').onclick=e=>{
  const action=e.target.closest('[data-leg]')?.dataset.leg;
  if(!action||!selected?.current(displayedRouting(doc))||!planVisible())return;
  closePointMenu();
  const focusMap=()=>(tools?.getScene3D()||map._ml).getCanvas().focus({preventScroll:true});
  if(action==='done'){clearSelection();focusMap();return;}
  if(routingBusy)return;
  const {legs,anchor}=selected;
  if(action==='delete'){
    focusMap(); // the bar hides with the selection: keep keyboard focus on the map
    if(anchor!==null){
      if(singleImportedLeg())return;
      return deleteAnchor(anchor===0&&loopClosed()?editorAnchors().length-1:anchor,{keepWaypoints:true});
    }
    const carry=[],pinned=[];
    let reconnect;
    return routeEdit(r=>{
      const before=r.anchors;
      reconnect=deleteLegs(r,legs);
      const kept=new Set(r.anchors);
      for(const p of before)if(!kept.has(p))carry.push([p,null]);
      for(const i of reconnect)pinned.push(i,i+1);
    },()=>reconnect,{carry,pinned,keepWaypoints:true});
  }
  routeEdit(r=>{
    for(const i of legs){
      r.legs[i].mode=action;
      if(action==='point')r.legs[i].points=[{...r.anchors[i]},{...r.anchors[i+1]}];
    }
  },()=>legs,{insist:legs,pinned:legs.flatMap(i=>[i,i+1]),reselect:selected});
};
const drawings=L.featureGroup().addTo(map),track=L.featureGroup().addTo(map),structureMarks=L.featureGroup().addTo(map);
// Steepness colours sit in their own pane above the route line and below the point markers, so a late profile
// answer can redraw them without rebuilding the editable route (and interrupting a drag).
map.createPane('steepness').style.zIndex=450;map.createPane('history').style.zIndex=380;map.getPane('steepness').style.pointerEvents='none';
const steepMarks=L.featureGroup().addTo(map);
// Unmaintained or rough trail (an informal path, a faint one, a scramble: routing.js roughness): dark dots along the
// line, so it reads differently from a maintained trail (solid) and from an off-trail straight section (white dashes).
function drawRough(layer,extra={}){doc.routing?.legs.forEach(leg=>(leg.rough||[]).forEach(([from,to])=>(layer===drawings&&line3D('route',leg.points.slice(from,to+1),'#2b1d12','dotted',4,.9),L.polyline(leg.points.slice(from,to+1).map(p=>[p.lat,p.lng]),{color:'#2b1d12',weight:4,dashArray:'0.1 8',lineCap:'round',opacity:.9,interactive:false,className:'rough-trail',...extra}).addTo(layer))));}
function drawSteepness(){steepMarks.clearLayers();const route=planVisible()?doc:selectedRoute();
  if(route)refreshSteepness(route.points);const runs=route&&steepnessFor(route.points);
  // The key shows only while the route is open (its card in Plan); a route merely left on the map does not need it.
  const open=planVisible();
  $('steep-legend').hidden=!open||!steepnessOn()||!map.hasLayer(drawings)||doc.points.length<2||runs?.length===0;$('steep-legend').classList.toggle('loading',!runs);if(!runs)return;
  // All runs in one source (each run's colour is data), so a long rolling route is not hundreds of map layers.
  L.geoJSON({type:'FeatureCollection',features:runs.map(r=>({type:'Feature',properties:{color:r.color},geometry:{type:'LineString',coordinates:r.points.map(p=>[p.lng,p.lat])}}))},{pane:'steepness',fill:false,interactive:false,lineCap:'butt',weight:Math.min(12,Math.max(1,Number(route.weight)||4))+1,style:f=>({color:f.properties.color})}).addTo(steepMarks);
  if(route!==doc)return;
  doc.routing?.legs.forEach(leg=>(leg.offTrail||[]).forEach(([from,to])=>L.polyline(leg.points.slice(from,to+1).map(p=>[p.lat,p.lng]),{pane:'steepness',color:'#ffffff',weight:3,dashArray:'3 7',opacity:.95,interactive:false}).addTo(steepMarks)));drawRough(steepMarks,{pane:'steepness'});}
window.addEventListener('steepnesschange',drawSteepness);drawings.on('add remove',drawSteepness);
$('steep-toggle').checked=steepnessOn();$('steep-toggle').onchange=e=>setSteepness(e.target.checked);
// With the edit pane collapsed the legend moves aside and shortens to the gentlest and steep bands (the rest behind ⌃).
{const legend=$('steep-legend'),more=document.createElement('button');
  const bands=BANDS.map((b,i)=>Object.assign(document.createElement('span'),{textContent:b.label,title:b.label,style:`--band:${b.color}`,className:i===0||b.label==='20–30%'?'key':''}));legend.append(...bands);
  more.type='button';more.className='steep-more';more.setAttribute('aria-label','Show all steepness bands');more.setAttribute('aria-expanded','false');
  more.innerHTML='<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
  // Opened, all six bands sit on one short line ("<5%" … "30%+"), clear of the map buttons.
  more.onclick=()=>{const open=legend.classList.toggle('open');bands.forEach((s,i)=>{s.textContent=open?BANDS[i].short:BANDS[i].label;});more.setAttribute('aria-expanded',String(open));more.setAttribute('aria-label',open?'Show fewer steepness bands':'Show all steepness bands');};
  legend.append(more);}
// Under a bridge or through a culvert the route is drawn broken, with a marker saying what it passes under.
function drawCrossings(){structureMarks.clearLayers();const found=planVisible()?crossingsFor(doc.points):[],covered=coverBridges(map,'route',map.hasLayer(drawings)?found:[]);for(const c of found){
  // Under a bridge on the vector maps, the bridge itself is drawn over the route (coverBridges): nothing more to mark.
  if(covered&&coveredUnder(c))continue;
  // An underpass: a solid dotted line on a white edge, drawn over the road, so the route plainly carries on beneath it.
  if(c.kind==='under')drawUnder(structureMarks,[stretch(doc.points,c.from,c.to)],Array.isArray(c.deck)?[c.deck]:[]);
  else if(c.kind!=='unknown')L.polyline(stretch(doc.points,c.from,c.to),{color:'#1d2b26',weight:9,dashArray:'2 7',opacity:.75,interactive:false,className:'route-under'}).addTo(structureMarks);
  // The dotted line says it on its own: no label for an underpass.
  if(c.kind==='under')continue;
  L.marker([c.lat,c.lng],{keyboard:false,icon:L.divIcon({className:'crossing-mark',html:`<span class="crossing-pill ${c.kind}">${crossingTag(c)}</span>`,iconSize:[0,0]})}).bindTooltip(Object.assign(document.createElement('span'),{textContent:crossingLabel(c)}),{direction:'top',offset:[0,-10]}).addTo(structureMarks);}}
window.addEventListener('crossingschange',drawCrossings);
const planOpenKey=storageKey('route-crafter-plan-open'),draftKey=storageKey('route-crafter-draft'), recordingKey=storageKey('route-crafter-recording');
const toast=installToast($('toast'));
const showTip=message=>toast(message,null,{tip:true});
installControlHints(showTip);
function api(path,method='GET',data,{headers,signal}={}){
  const load=()=>requestAPI(path,method,data,headers,signal);
  return path==='snap'&&method==='POST'&&tools&&identityOk?tools.snap(data,load):load();
}
async function requestAPI(path,method,data,extra={},signal){
  // A weak signal can leave a request hanging with no error. Give up when no response has started within 60 s (plus
  // upload time at 10 kB/s for large bodies), so saves report back and Snap falls back to the offline trail network.
  // A response that has started is never cut off, however slowly it arrives.
  const payload=data?JSON.stringify(data):undefined,control=new AbortController(),timer=setTimeout(()=>control.abort(),60000+(payload?payload.length/10:0));
  const cancel=()=>control.abort();
  if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});
  let response;
  try{response=await serverFetch('/api/'+path,{method,headers:{...(login&&path!=='session'?{'X-RC-Account':login}:{}),...extra,...(data?{'Content-Type':'application/json'}:{})},...(data?{body:payload}:{}),signal:control.signal});}
  catch(e){signal?.removeEventListener('abort',cancel);if(signal?.aborted)throw e;if(control.signal.aborted)connection.suspect();if(path==='snap'&&tools)return tools.snapOffline(data);const message=navigator.onLine===false?'You are offline.':'Can’t reach your server.';
    throw new TypeError(planVisible()?message+' Your draft is kept.':message,{cause:e});}
  finally{clearTimeout(timer);}
  // The Tailscale proxy answers with HTML when the service is restarting or down.
  let result;try{result=await response.json();}catch(e){if(signal?.aborted)throw e;connection.suspect();const error=Error(response.status>=500?'Server not responding. Try again shortly.':`Server error (${response.status}).`+(planVisible()?' Your draft is kept.':''));error.status=response.status;throw error;}finally{signal?.removeEventListener('abort',cancel);}
  if(path==='session'&&response.ok&&(response.redirected||result?.ok!==true||typeof result.auth!=='string')){
    connection.suspect();throw new TypeError('Unexpected sign-in response. Check your network connection.');
  }
  if(response.redirected)connection.suspect();
  else if(response.headers.get('content-type')?.includes('application/json'))connection.answered();
  if(!response.ok){if(response.status===401&&!signingOut&&!googleSignIn(result,flushLocal,storageBanner))showLogin(result.auth,result.error);const error=Error(result.error||'Unable to connect.');error.status=response.status;error.body=result;throw error;}
  if(method!=='GET'&&/^(routes|activities|folders)(\/|$)/.test(path)){libraryRevision++;libraryAt=0;}
  if(method!=='GET'&&/^routes(\/|$)/.test(path)){
    const {createVersion,...route}=result;
    if(method==='DELETE')await tools?.cacheRoute(path.slice(7),null).catch(()=>{});
    else if(route.id)await tools?.cacheRoute(route.id,route).catch(()=>{});
  }
  return result;
}
let persistTimer=null,draftWriteFailed=false;
function persist(){
  clearTimeout(persistTimer);persistTimer=null;doc.name=$('route-name').value;
  try{localStorage.setItem(draftKey,JSON.stringify(doc));localStorage.removeItem(draftKey+':exported');draftWriteFailed=false;}
  catch{if(!draftWriteFailed)toast('Storage full. Keep this page open.');draftWriteFailed=true;}
}
// Typing a name or notes must not re-serialize a long track on every keystroke: write once typing pauses, and at once when the page is hidden.
function persistSoon(){clearTimeout(persistTimer);persistTimer=setTimeout(persist,400);}
// `save` is false only for the redraw that starts a route calculation: nothing has changed yet.
// Crosshair while a tap would place a point (route points, checkpoints, tracing).
const planVisible=()=>editingRoute(doc,currentTab,document.body.dataset,viewedActivity);
let libraryLoaded=false;
const updateHints=plannerHints($('map-hint'),$('first-point-hint'),$('dismiss-map-hint'));
function paintPlannerHints(){
  updateHints({page:document.body.dataset.page,editing:planVisible(),pointCount:doc.points.length,savedCount:routes.length,libraryLoaded,
    mode:mode==='checkpoint'?mode:$('snap-mode').value});
}
window.addEventListener('librarychange',paintPlannerHints);
const traceMode=()=>planVisible()&&mode==='draw'&&$('snap-mode').value==='trace';
function updateCursor(){const plan=planVisible();map.getContainer().classList.toggle('placing',plan);if(!plan){closePointMenu();$('steep-legend').hidden=true;}
  // The 3D map reads these to offer the same editing (points, drags, bends) while it is showing.
  document.body.dataset.editMode=plan&&mode==='draw'?$('snap-mode').value:mode;document.body.dataset.editing=plan?'1':'';document.body.dataset.routing=routingBusy?'1':'';}
function syncOutAndBack(){if(!doc.outAndBack||!doc.routing)return;const out=flatten(doc.routing);if(out.length<2){delete doc.outAndBack;return;}if(out.length>ONE_WAY_LIMIT){delete doc.outAndBack;doc.points=out;toast('Length limit reached. Route now one-way.');return;}doc.points=outAndBackPath(doc.routing);}
// ---- Where you've hiked: the latest recorded track of each route (and of each hike that followed no route), drawn
// faintly under everything else so a zoomed-out map shows where you have been. Tap one for its details. ----
let historyFC=null,historyItems=[],historyLine=null,hits=null;
// The latest hike of each trail is drawn; every hike knows its trail's other hikes (its history), newest first.
let hikeGroupOf=new Map();
function latestHikes(){hikeGroupOf=new Map();const out=[];for(const g of hikeGroups(activities)){out.push(g[0]);for(const h of g)hikeGroupOf.set(h.id,g);}return out;}
// A trail hiked more than once: tapping its line lists every hike of it, newest first; one opens its page.
// Right-click (or long-press) a route on the map: plan together on a route shared with you for editing, edit your own,
// or open its details, without going through My Content first.
window.addEventListener('route-menu-3d',e=>{const {item,at,show}=e.detail||{};if(item&&at)routeMenu(item,at,show);});
// Driving directions to a trailhead: to the nearest point a car can reach (the server's road data), in Apple Maps.
async function driveTo(trailhead){const w=window.open('about:blank','_blank');if(w)w.opener=null;let to=trailhead,road='';
  try{const r=await api(`trailhead-access?lat=${trailhead.lat}&lng=${trailhead.lng}`);if(!r.none){to=r;road=r.road;}}catch{}
  const url=`https://maps.apple.com/?daddr=${Number(to.lat).toFixed(6)},${Number(to.lng).toFixed(6)}&dirflg=d`;if(!w)return toast('Allow pop-ups for driving directions.');w.location.href=url;
  toast(road?`Directions to ${road}.`:'Driving directions to the trailhead.');}
function routeMenu(item,at,show){const edit=()=>window.dispatchEvent(new CustomEvent('edit-route',{detail:{item}})),details=()=>openDetail(item,false);
  const who=item.sharedByName||item.sharedBy,start=(sameRoute(item,doc)?canonical(doc).points[0]:null)||item.points?.[0],drive=start?[['Driving directions to the trailhead',false,()=>driveTo(start),'drive','Directions']]:[];
  return menu({lat:at.lat,lng:at.lng},[
    ...(item.sharedBy?item.canEdit?[['Plan together (edit)',true,edit,'together','Co-edit']]:item.canSuggest?[['Suggest changes',true,edit,'suggest','Suggest']]:[]:[['Edit route',true,edit,'edit','Edit']]),
    [item.sharedBy?`Details · from ${who}`:'Details',false,details,'details','Details'],...drive
  ],show);}
function hikeHistory(group,at){closePointMenu();const box=document.createElement('div');box.className='point-menu hike-history';
  box.append(Object.assign(document.createElement('p'),{className:'pm-title',textContent:`Hiked ${group.length} times`}));
  const span=h=>{const s=(Date.parse(h.endedAt)-Date.parse(h.startedAt))/1000;if(!(s>0))return '';const m=Math.round(s/60);return m<60?`${m} min`:`${Math.floor(m/60)} h ${String(m%60).padStart(2,'0')} min`;};
  for(const h of group){const b=document.createElement('button');b.type='button';b.className='pm-action';
    b.append(Object.assign(document.createElement('b'),{textContent:new Date(h.startedAt||h.endedAt).toLocaleString([],{dateStyle:'medium',timeStyle:'short'})}),Object.assign(document.createElement('small'),{textContent:[formatDistance(h.distance||0),span(h)].filter(Boolean).join(' · ')}));
    b.onclick=()=>{closePointMenu();openDetail(h,true);};box.append(b);}
  pointPopup=L.popup({maxWidth:260}).setLatLng(at).setContent(box).openOn(map);}
// A light copy of each hike for the faint overview: simplified so it stays within a few metres of the real track (keeping
// every n-th point drew straight shortcuts across bends and pauses), and cheap with hundreds of hikes.
const overviewCache={hike:new Map(),route:new Map()};
function overviewFeatures(kind,items){
  const theme=routeTheme(),hikes=kind==='hike',old=overviewCache[kind],next=overviewCache[kind]=new Map();
  return items.flatMap((entry,i)=>{
    const route=hikes?entry:entry.route;
    const key=[kind,route.sharedBy,route.id,route.updatedAt,route.points.length,entry.live?editSeq:'',hikes?JSON.stringify(route.pauses||[]):''].join('|');
    const coords=old.get(key)||(hikes?drawnSegments(route):[route.points,...(entry.planningLines||[])]).map(seg=>simplifyLine(seg,6).map(p=>[p.lng,p.lat])).filter(l=>l.length>1);
    next.set(key,coords);
    if(hikes)return coords.length?[{type:'Feature',properties:{i},geometry:{type:'MultiLineString',coordinates:coords}}]:[];
    const color=routeStyle(route,null,null,theme).color;
    return coords.map(line=>({type:'Feature',properties:{i,color},geometry:{type:'LineString',coordinates:line}}));
  });
}
// Background routes share one cased line layer and one hit layer. The preview and editor draw the foreground.
let savedFC=null,savedItems=[],savedLine=null,savedInputs=[];
const flatTags=trailheadTags(map._ml,L.gl.Marker,item=>openDetail(item,false));
var sharedRoutes=[];
let sharedRequest=0;
function refreshSharedRoutes(){if(!identityOk)return;const request=++sharedRequest;
  api('shared-with-me?kind=routes').then(list=>{
    if(request!==sharedRequest)return;
    sharedRoutes=list;drawSaved();
    const grant=doc.grantId&&list.find(r=>r.grantId===doc.grantId&&r.id===doc.id);
    if(grant&&(grant.canSuggest||grant.canEdit))syncEditorRole(doc,grant);
  },()=>{});
}
function syncEditorRole(route,grant){
  if(!!route.canSuggest===!!grant.canSuggest&&!!route.canEdit===!!grant.canEdit)return;
  if(grant.canSuggest){
    // A handoff can arrive mid-edit. Keep edits the proposal cannot carry before showing its owner's fields.
    unswap(route);const ownerFields=MERGED.filter(k=>!proposalFields.includes(k));
    if(hasUnsavedChanges(route,getSyncBase(route)||grant,ownerFields)){
      const copy=unshare(structuredClone(route));copy.id=crypto.randomUUID();copy.name=(copy.name+' (my copy)').slice(0,120);
      delete copy.updatedAt;delete copy.createId;delete copy.draft;copy.lines=ownCopyLines(copy,myLogin);
      conflictCopies.push(copy);keepCopies();renderLibrary();toast('Your previous editor changes are in My Content as a local copy.');
    }
    const wasOutBack=route.outAndBack;
    for(const key of ownerFields){if(grant[key]===undefined)delete route[key];else route[key]=structuredClone(grant[key]);}
    if(wasOutBack!==route.outAndBack&&route.routing)route.points=routePath(route.routing,!!route.outAndBack);
    if(route===doc)$('route-name').value=route.name;
  }
  route.canSuggest=!!grant.canSuggest;route.canEdit=!!grant.canEdit;
  if(!route.canSuggest)sentSuggestion.delete(route);
  if(route===doc){history=[];future=[];persist();render(false);}
}
window.addEventListener('shared-changed',refreshSharedRoutes);
// What is happening on your routes: suggestions waiting (route-activity) and who each is shared with (grants), shown as
// a chip on the route in My Content and on the map. `var`: drawSaved() can run before this point.
var routeActivity=new Map(),routeSharing=new Map(),activityLayer=null;
const PEOPLE_ICON='<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3.2" fill="currentColor"/><path d="M3 19c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5z" fill="currentColor"/><circle cx="17" cy="9" r="2.6" fill="currentColor" opacity=".7"/><path d="M15.5 13.7c3 .2 5.5 2.2 5.5 5.3h-4.4" fill="currentColor" opacity=".7"/></svg>';
var activityTimer=null,activitySeq=0;
function refreshActivity(){if(!identityOk)return;clearTimeout(activityTimer);activityTimer=setTimeout(fetchActivity,300);}
function fetchActivity(){const seq=++activitySeq;
  Promise.all([api('route-activity').catch(()=>null),api('grants').catch(()=>null)]).then(([list,grants])=>{if(seq!==activitySeq||!list||!grants)return;
    routeActivity=new Map(list.map(a=>[a.id,a]));routeSharing=new Map();
    // Whether each route asked about is shared for editing (planningTogether asks once): kept current, so sharing the
    // open route for editing offers Plan my own line at once, and stopping takes it away.
    for(const id of routeShared?.keys()||[])routeShared.set(id,grants.some(g=>g.level==='edit'&&g.scope.kind==='routes'&&g.scope.id===id));paintLines();
    for(const g of grants){const who=g.granteeName||g.grantee,ids=g.scope.kind==='routes'?[g.scope.id]:g.scope.folder!==undefined?routes.filter(r=>r.folder===g.scope.folder).map(r=>r.id):[];
      for(const id of ids)routeSharing.set(id,[...new Set([...(routeSharing.get(id)||[]),who])]);}
    renderLibrary();drawActivity();window.dispatchEvent(new CustomEvent('activitychange'));});}
window.addEventListener('activity-changed',refreshActivity);
const activityText=a=>a.people.map(p=>`${p.name} suggested ${p.count} change${p.count>1?'s':''}`).join(', ');
// On the map: the chip halfway along each of your routes with suggestions waiting; a tap opens it in the planner to review.
function drawActivity(){activityLayer??=L.layerGroup().addTo(map);activityLayer.clearLayers();const chips3D=[];
  for(const [id,a] of routeActivity){const r=routes.find(x=>x.id===id);if(!r?.points?.length||doc.id===id)continue;
    const at=halfway(r.points),c=safeColor(a.people[0]?.color);
    const m=L.marker([at.lat,at.lng],{keyboard:false,zIndexOffset:200,icon:L.divIcon({className:'activity-mark',html:'',iconSize:[0,0]})}).addTo(activityLayer),el=m.getElement();if(!el)continue;
    const b=document.createElement('button');b.type='button';b.className='activity-chip';b.style.setProperty('--person',c);b.textContent=String(a.count);
    b.title=say(`${activityText(a)} on “${r.name}”. Tap to review.`);b.setAttribute('aria-label',b.title);
    b.onclick=e=>{e.stopPropagation();window.dispatchEvent(new CustomEvent('edit-route',{detail:{item:routes.find(x=>x.id===id)||r}}));};el.append(b);
    chips3D.push({lng:at.lng,lat:at.lat,z:8,key:JSON.stringify(['chip',id,a.count,c,r.name,r.updatedAt]),make:()=>{const w=document.createElement('div');w.className='activity-mark';const c3=b.cloneNode(true);c3.onclick=b.onclick;w.append(c3);return w;}});}
  tools?.setOverlay3D('activity',{lines:[],markers:chips3D});}
let focusItem=null;
const selectedRoute=()=>focusItem&&!focusItem.activity?focusItem.item:null;
function drawSaved(){
  const edited=planVisible()?doc:null,selected=selectedRoute(),theme=routeTheme();
  const background=routeStyle(doc,edited,selected,theme).state==='background';
  const {opacity,showTags}=backgroundPresentation(edited,focusItem,viewedActivity,document.body.classList.contains('playing-back'));
  const inputs=[routes,sharedRoutes,doc,doc.id,selected,background,theme,opacity,showTags,background&&editSeq,background&&doc.updatedAt];
  if(inputs.every((v,i)=>v===savedInputs[i]))return;
  savedInputs=inputs;
  const entries=backgroundRouteEntries(doc,routes,sharedRoutes,edited,selected),tags=showTags?entries:[];
  savedItems=entries.map(entry=>entry.item);
  const features=overviewFeatures('route',entries),{casing}=routeStyle({},null,null,theme);
  savedFC=features.length?{type:'FeatureCollection',features}:null;
  savedLine?.remove();
  savedLine=savedFC&&L.geoJSON(savedFC,{pane:'history',fill:false,interactive:false,casing,weight:3,
    opacity,style:f=>({color:f.properties.color})}).addTo(map);
  flatTags.set(tags);tools?.setSaved3D(savedFC&&{fc:savedFC,items:savedItems,casing,opacity,tags});
  syncHits();if(routeActivity?.size)drawActivity();
}
window.addEventListener('themechange',()=>render(false));
function drawHistory(){historyLine?.remove();historyLine=null;historyItems=latestHikes();
  const features=overviewFeatures('hike',historyItems);
  historyFC=features.length?{type:'FeatureCollection',features}:null;tools?.setHistory3D(historyFC&&{fc:historyFC,items:historyItems});
  if(historyFC)historyLine=L.geoJSON(historyFC,{pane:'history',color:'#c06942',weight:3,opacity:focusItem||viewedActivity?.15:.55,fill:false,interactive:false}).addTo(map);
  drawSaved();syncHits();}
// Every caller here is a tap on the map itself: open the details pane and leave the camera where you put it.
const openDetail=(item,activity)=>window.dispatchEvent(new CustomEvent('open-detail',{detail:{item,activity,fit:false}}));
// Wide invisible tap targets on the open route and on past hikes. Off while editing a route or placing a markup, so those
// taps still add points.
let hitInputs=[];
function syncHits(){const want=document.body.dataset.page!=='plan'&&!map.getContainer().classList.contains('placing-tool');
  const inputs=[want,focusItem,viewedActivity,savedFC,historyFC];
  if(inputs.every((v,i)=>v===hitInputs[i]))return;hitInputs=inputs;
  hits??=L.featureGroup().addTo(map);hits.clearLayers();if(!want)return;
  if(focusItem&&!focusItem.activity){const {item}=focusItem;L.polyline(item.points.map(p=>[p.lat,p.lng]),{weight:24,opacity:0,bubblingMouseEvents:false}).on('click',()=>openDetail(item,false)).on('contextmenu',e=>routeMenu(item,e.latlng)).addTo(hits);}
  if(viewedActivity){const item=viewedActivity;L.polyline(trackSegments(item.points,item.pauses).map(s=>s.map(p=>[p.lat,p.lng])),{weight:24,opacity:0,bubblingMouseEvents:false}).on('click',()=>openDetail(item,true)).addTo(hits);}
  if(savedFC)L.geoJSON(savedFC,{pane:'history',color:'#000',weight:22,opacity:0,fill:false,interactive:true,bubblingMouseEvents:false}).on('click',e=>{const r=savedItems[e.features?.[0]?.properties?.i];if(r)openDetail(r,false);}).on('contextmenu',e=>{const r=savedItems[e.features?.[0]?.properties?.i];if(r)routeMenu(r,e.latlng);}).addTo(hits);
  // Past hikes go last: the first handler takes a tap, so the track or route you are viewing wins where they overlap.
  if(historyFC)L.geoJSON(historyFC,{pane:'history',color:'#000',weight:22,opacity:0,fill:false,interactive:true,bubblingMouseEvents:false}).on('click',e=>{const item=historyItems[e.features?.[0]?.properties?.i];if(!item)return;const g=hikeGroupOf.get(item.id);if(g?.length>1)hikeHistory(g,e.latlng);else openDetail(item,true);}).addTo(hits);}
window.addEventListener('pagechange',()=>syncHits());
const viewed3D=item=>({lines:drawnSegments(item).map(seg=>seg.map(p=>[p.lng,p.lat])),assumed:assumedLines(item).map(l=>l.map(p=>[p.lng,p.lat])),color:'#c06942',item,activity:true,key:`a:${item.id}:${item.updatedAt||item.points.length}`});
window.addEventListener('preview-cleared',()=>tools?.setViewed3D(viewedActivity?viewed3D(viewedActivity):null));
new MutationObserver(()=>syncHits()).observe(map.getContainer(),{attributes:true,attributeFilter:['class']});
// What the detail page is showing (shell.js): the open route fades while you look at something else.
function fadeOverview(){const dim=focusItem||viewedActivity||document.body.classList.contains('playing-back');historyLine?.setLineOpacity(dim?.15:.55);drawSaved();}
window.addEventListener('playbackchange',fadeOverview);
window.addEventListener('preview-shown',e=>{const was=focusItem;focusItem=e.detail;render(false);if(!was)fadeOverview();});
window.addEventListener('preview-cleared',()=>{if(focusItem){focusItem=null;render(false);fadeOverview();}});
let laneMemo=null;const lanesOf=pts=>{if(laneMemo?.pts!==pts||laneMemo.n!==pts.length)laneMemo={pts,n:pts.length,runs:laneRuns(pts)};return laneMemo.runs;};// worked out once per geometry
const forecasts=waypointForecasts(api);
let schedule,updateChips,pace=defaultPace,paceRevision;
const profiles=paceProfiles();
function currentSchedule(){
  const points=doc._main?.points??doc.points;
  return routeSchedule(doc,map.getCenter(),profiles.get(doc,points),pace);
}
function paintRoutePace(element,item){
  showPace(element,routeEffort(item.points,profiles.get(item,item.points,item._editing),pace),pace);
}
function paintPlanTime(){
  if(doc._editing)paintRoutePace($('duration'),doc);
  else showPace($('duration'),schedule.effort,pace);
}
function refreshPaceViews(){
  schedule=currentSchedule();updateChips?.(schedule);temperature?.sync();
  paintPlanTime();shell.refreshDetailPace();
}
async function syncPace(index){
  const key=JSON.stringify([myLogin,index.map(a=>[a.id,a.updatedAt])]);
  if(key===paceRevision)return;
  paceRevision=key;
  try{
    const value=await api('pace','GET',undefined,{headers:{'X-RC-Account':myLogin}});
    if(paceRevision!==key)return;
    pace=value;refreshPaceViews();
  }catch{if(paceRevision===key)paceRevision=undefined;} // retry on the next sync
}
function weatherSchedule(){
  if(activeWeatherRoute())return schedule;
  const route=focusItem&&!focusItem.activity&&!viewedActivity?focusItem.item:null;
  return routeSchedule(route,map.getCenter(),route&&profiles.get(route,route.points),pace);
}
function render(save=true){closePointMenu();seasonImagery?.refresh();sunDial?.refresh();if(selected&&(!selected.current(displayedRouting(doc))||!planVisible()||mode==='checkpoint'))clearSelection();
  // Redrawing removes the point being dragged (and its dragend never comes): no drag is under way after this.
  pointDrag=false;dragGhost(null);(o3d??={presence:{lines:[],markers:[]}}).route={lines:[],markers:[]};autoName();syncOutAndBack();autosaveSoon();drawSaved();
  schedule=currentSchedule();temperature?.sync();
  drawings.clearLayers();updateCursor();if(planVisible())refreshCrossings(doc.points);drawCrossings();drawSteepness();
  const editing=planVisible(),editable=editing&&!routingBusy,appearance=routeStyle(doc,editing?doc:null,selectedRoute(),routeTheme());
  if(editing&&doc.points.length>1){const line=doc.points.map(p=>[p.lat,p.lng]),weight=routeStrokeWidth(doc.weight);
    L.polyline(line,{color:appearance.casing,weight:weight+3,opacity:.9,interactive:false}).addTo(drawings);
    const style={color:appearance.color,weight,opacity:1,dashArray:doc.dashed?'8 6':null,interactive:false,arrows:true};
    // Where the route passes the same ground twice (a loop sharing a stretch, an out & back), each pass is its own thin
    // lane to the right of its direction of travel, so the two show side by side; chevrons show the way round.
    // Planned together: each leg is drawn in the color of the person who drew it (legs with no author keep the route's).
    const legs=authorRanges();if(legs)for(const r of legs)if(r.color)line3D("route",doc.points.slice(r.from,r.to+1),r.color,"solid",6,1);
    for(const [a,b,shared] of lanesOf(doc.points)){const lane=shared?{...style,weight:6,offset:4,arrowSize:.75}:style;
      if(!legs){L.polyline(line.slice(a,b+1),lane).addTo(drawings);continue;}
      for(const r of legs){const from=Math.max(a,r.from),to=Math.min(b,r.to);if(to>from)L.polyline(line.slice(from,to+1),{...lane,color:r.color||lane.color}).addTo(drawings);}}}
  // Other people's lines over the route: where they share a trail it shows the color of whoever drew it there first
  // (their line was there before your route came along it); your route points still show on it.
  if(!viewedActivity&&(editing||sameRoute(doc,selectedRoute())))drawPlanningLines(editing);
  if(editing){
    if(doc.lines?.length){updateGap();drawGap();}else{gapState=null;gapAll=false;}
    drawSuggestions();
  }
  // Off mapped trails (unofficial paths, or no trail nearby): dashed, so a straight section is never mistaken for a trail.
  if(editing)doc.routing?.legs.forEach(leg=>(leg.offTrail||[]).forEach(([from,to])=>L.polyline(leg.points.slice(from,to+1).map(p=>[p.lat,p.lng]),{color:'#ffffff',weight:3,dashArray:'3 7',opacity:.95,interactive:false,className:'off-trail'}).addTo(drawings)));
  if(editing)drawRough(drawings);
  // Drag the line between two points to bend the route there (adds a point where you let go).
  if(editable&&mode!=='checkpoint')displayedRouting(doc).legs.forEach((leg,i)=>{if(leg.points.length<2)return;const hit=L.polyline(leg.points.map(p=>[p.lat,p.lng]),{weight:26,opacity:0,bubblingMouseEvents:false,className:'leg-hit'}).addTo(drawings);hit.on('pointerdown',e=>startBend(e.originalEvent,i));});
  syncHits();
  const anchors=editorAnchors();
  const closed=loopClosed();
  if(editing)anchors.forEach((p,i)=>{if(anchors.length>500&&i%Math.ceil(anchors.length/500)&&i!==anchors.length-1)return;
    // A closed loop shows one point where it starts and ends.
    if(closed&&i===anchors.length-1)return;
    const role=i===0?(closed?'start loop':'start'):i===anchors.length-1?'finish':'';let dragged=false;
    // Trace by hand starts strokes on the finish point, so there it does not move.
    const pinned=role==='finish'&&traceMode();
    const marker=L.marker([p.lat,p.lng],{draggable:editable&&!pinned,interactive:editable,keyboard:editable,title:i===0?(closed?'Start and finish':'Start'):role==='finish'?'Finish':`Point ${i+1}`,icon:L.divIcon({className:'route-point-hit',html:`<span class="route-point ${role}"></span>${joinedPin(p)}`,iconSize:[44,44],iconAnchor:[22,22]})}).addTo(drawings)
      .on('dragstart',()=>{dragged=true;pointDrag=true;}).on('drag',e=>dragGhost(anchors,i,e.latlng))
      .on('dragend',e=>{pointDrag=false;dragGhost(null);drop(e.target.getLatLng());});
    // Dragging a closed loop's start moves start and end together.
    const drop=to=>{if(closed&&i===0)moveLoopStart(to);else moveAnchor(i,to);};
    if(editable){const el=marker.getElement();if(!el)return;
      // A tap opens the point's menu (close the loop, make it a waypoint, remove it).
      el.addEventListener('click',e=>{e.stopPropagation();if(dragged){dragged=false;return;}selectLegs(adjacentLegs(i,anchors.length-1,closed),i);anchorMenu(i,p,{closed});});
      onRightClick(el,()=>anchorMenu(i,p,{closed}));
      if(!pinned)pickUp(marker,p,{move:ll=>{pointDrag=!!ll;dragGhost(ll&&anchors,i,ll);},drop:to=>{pointDrag=false;dragGhost(null);drop(to);}});}});
  if(editing&&doc.outAndBack&&anchors.length>1){const t=anchors.at(-1);L.marker([t.lat,t.lng],{interactive:false,keyboard:false,icon:L.divIcon({className:'crossing-mark',html:'<span class="crossing-pill turnaround">Turn around</span>',iconSize:[0,0]})}).addTo(drawings);}
  paintShare();phoneButton();$('route-name').readOnly=!!doc.canSuggest;
  $('route-name').title=doc.canSuggest?say('Only the route owner or an editor can change this.'):'';
  if(doc.canSuggest)$('route-name').setAttribute('aria-describedby','route-fields-hint');else $('route-name').removeAttribute('aria-describedby');
  $('out-back').setAttribute('aria-pressed',String(!!doc.outAndBack));$('out-back').classList.toggle('active',!!doc.outAndBack);
  availability($('out-back'),outBackReason());
  if(editing)doc.checkpoints.forEach((p,i)=>{if(anchors.some(a=>metres(a,p)<1))return;/* drawn on its route point */const place=q=>{remember();Object.assign(doc.checkpoints[i],{lat:q.lat,lng:q.lng});render();};
    const marker=L.marker([p.lat,p.lng],{draggable:editable,icon:L.divIcon({className:'checkpoint-marker',html:`<span>${i+1}</span>`,iconSize:[25,25],iconAnchor:[12,25]})}).addTo(drawings).bindTooltip(Object.assign(document.createElement('span'),{textContent:p.name})).on('dragend',e=>place(e.target.getLatLng()));
    const el=editable&&marker.getElement();if(!el)return;
    el.addEventListener('click',e=>{e.stopPropagation();waypointMenu(i,p);});onRightClick(el,()=>waypointMenu(i,p));
    pickUp(marker,p,{drop:place});});
  $('distance').closest('.stats').hidden=doc.points.length<2;
  $('waypoint-heading').hidden=$('checkpoints').hidden=!doc.checkpoints.length;
  const meters=distance(doc.points),shown=distanceParts(meters);$('distance').replaceChildren(document.createTextNode(shown.value),Object.assign(document.createElement('small'),{textContent:' '+shown.unit}));
  paintPermits();paintPlanTime();$('checkpoint-count').hidden=!doc.checkpoints.length;$('checkpoint-count').textContent=doc.checkpoints.length;
  paintPlannerHints();
  for(const b of $('segment-actions').querySelectorAll('button:not([data-leg=done])'))b.disabled=routingBusy;
  paintUndo();
  const wait=routingBusy?'Wait for the route calculation to finish.':'',two='Add at least two route points.';
  availability($('reverse'),wait||(doc.outAndBack?'Turn off Out & back to reverse the way out.':doc.points.length<2?two:''));
  availability($('clear-route'),clearReason());
  availability($('export'),wait||(canonical(doc).points.length<2?'Add two points to the main route to export it.':''));
  if($('export').disabled){$('export-menu').hidden=true;$('export').setAttribute('aria-expanded','false');}
  availability($('fit'),doc.points.length?'':'Add a route point to fit it on the map.');
  availability($('snap-mode'),wait);$('route-status').textContent=routingBusy?'Finding a walking route…':doc.routing?.legs.some(l=>l.rough?.length)?'Dotted: unmaintained or rough trail (an informal path, a faint one, or a scramble)':doc.routing?.legs.some(l=>l.mode==='snap')?'Following mapped trails':$('snap-mode').value==='snap'?'Snapping to trails':$('snap-mode').value==='trace'?'Trace: drag along the trail you see':'Straight line';
  availability($('snap-existing'),wait||(anchors.length<2?'Add two route anchors to snap.':anchors.length>500?'Reduce the route to 500 anchors or fewer.':''));
  updateChips=drawSchedule({route:doc,schedule,editable,visible:editing,routingBusy,forecasts,toast,
    change:(item,key,time)=>{if(!planVisible()||routingBusy||doc.sharedBy&&!doc.canEdit&&(!doc.canSuggest||key==='startTime')||item!==doc&&!doc.checkpoints.includes(item))return;remember();if(time)item[key]=time;else delete item[key];render();},
    rename:(p,name)=>{editSeq++;p.name=name;schedule=currentSchedule();temperature?.sync();persistSoon();autosaveSoon();},
    remove:i=>{remember();doc.checkpoints.splice(i,1);render();}});
  // The same overlays in 3D (everything drawn above for the 2D map).
  tools?.setOverlay3D("route",o3d.route);
  if(save)persist();
  window.dispatchEvent(new CustomEvent('routechange'));
}
const snapLeg=(start,end)=>api('snap','POST',{start,end,lenient:true});
async function routeEdit(edit,indices,{pinned=[],carry=[],keepWaypoints=false,insist=[],reselect=null}={}){if(routingBusy)return toast('Wait for the current route calculation.');const original=doc,target=editTarget(doc),candidate=routingOf(doc),before=candidate.anchors.slice();edit(candidate);
  if(candidate.anchors.length>500)return toast('Route limit reached (500 points).');
  {const lock=lockedStretch(candidate);if(lock)return toast(`That stretch is ${personName(lock)}’s; only they can change it.${doc._editing?' Add to the line’s ends instead.':''}`);}
  routingBusy=true;render(false);const off=[],c=map.getCenter(),metresPerPixel=40075016.686*Math.cos(c.lat*Math.PI/180)/2**(map.getZoom()+8);
  // How close counts as "on the trail" follows the zoom: about a fingertip (28 px) on screen.
  const tolerance=Math.min(150,Math.max(12,28*metresPerPixel));
  let walked=false;const snapThis=(x,y)=>snapLeg(x,y).then(r=>{if(r.usedTracks)walked=true;return r;});
  try{await calculate(candidate,indices(candidate),snapThis,()=>toast('Cached trails. Check access and closures.'),{tolerance,insist:new Set(insist),onOffTrail:o=>off.push(o),water:lines=>api('water','POST',{lines}),
    // On a shared line, the ends of other people's stretches stay exactly where they are: yours is routed to them.
    pinned:new Set([...pinned,...(doc._editing?[...heldAnchors(candidate,myLogin),...heldStarts(candidate)]:doc.grantId?heldAnchors(joinedOnly(candidate),myLogin):[])])});if(doc!==original)return;if(!stillTarget(target,doc)){toast('You switched lines while this was calculated, so it was not applied.');return;}
  {const lock=lockedStretch(candidate);if(lock){toast(`That would move a stretch ${personName(lock)} drew; only they can change it.${doc._editing?' Add to the line’s ends instead.':''}`);return;}}
  
  if(off.length){const m=Math.round(off.reduce((n,o)=>n+o.meters,0)),far=off.some(o=>o.none);const unmapped=off.some(o=>o.unmapped);toast(far||unmapped?'Unmapped stretch drawn straight (dashed).':`Dashed stretch: ${formatDistance(m)} off-trail.`);}remember();markNewLegs(doc.routing,candidate);doc.routing=candidate;doc.points=flatten(candidate);delete doc.elevation;
  // Move or remove attached waypoints before saving the edit. A waypoint kept on its own must not pull the route back.
  for(const [from,to] of carry){const at=joinedWaypoints(from);if(!to&&!keepWaypoints)doc.checkpoints=doc.checkpoints.filter(c=>!at.includes(c));else for(const c of at)Object.assign(c,to?{lat:to.lat,lng:to.lng}:{guide:false});}
  if(reselect&&reselect===selected&&planVisible())selectLegs(reselect.legs,reselect.anchor);
  noteEdit(before);return true;}catch(e){toast(e.message);}finally{routingBusy=false;render();}}
// In Snap mode a tapped point also goes by the waypoints you dropped on the way there (not yet on the route), so the
// waypoints guide where it goes; each becomes a route point, kept exactly on its waypoint. Undo takes the whole tap back.
async function addAnchor(p,legMode=$('snap-mode').value==='trace'?'point':$('snap-mode').value,{guided=true,pinEnd=false}={}){if(!doc.points.length){
    // The first point too: not in a lake or the sea (later ones are checked with their legs, route-edit.js checkWater).
    if(routingBusy)return false;const original=doc;routingBusy=true;render();
    try{const w=await Promise.race([api('water','POST',{lines:[[p]]}),new Promise(r=>setTimeout(()=>r(null),4000))]);if(w?.available&&w.lines?.[0]?.end){toast('Place the point on land.');return false;}}catch{}finally{routingBusy=false;render();}
    if(doc!==original||doc.points.length)return false;
    remember();doc.points=[p];doc.routing={anchors:[p],legs:[]};render();return true;}
  // Everything already drawn counts as route: yours, the route itself while you are on your own line, and everyone's lines.
  const drawn=[doc.points,...(doc._editing?[doc._main?.points||[]]:[]),...(doc.lines||[]).filter(l=>l.id!==doc._editing).map(l=>flatten(l.routing))];
  const from=editorAnchors(),vias=guided&&legMode==='snap'?viaWaypoints(drawn,doc.checkpoints,from.at(-1),p):[],n=from.length,original=doc,before=doc.routing;
  const go=stops=>routeEdit(r=>{for(const q of stops){r.anchors.push(q);r.legs.push({mode:legMode,points:[r.anchors.at(-2),q]});}},r=>stops.map((_,k)=>r.legs.length-stops.length+k),{pinned:(pinEnd?stops:stops.slice(0,-1)).map((_,k)=>n+k)});
  let ok=await go([...vias,p]);
  // A waypoint no trail reaches (or one too many route points) must not block the tap: straight to it without them.
  if(ok!==true&&vias.length&&doc===original&&doc.routing===before){ok=await go([p]);if(ok===true)toast(`Route skips unreachable waypoint${vias.length>1?'s':''}.`);return ok===true;}
  return ok===true;}
// Trace by hand in either view: one point-draw leg, sampled about every 4 m, including the release point.
function appendTrace(points){
  const trace=[points[0]];for(const p of points.slice(1))if(distance([trace.at(-1),p])>=4)trace.push(p);
  if(metres(trace.at(-1),points.at(-1))>0)trace.push(points.at(-1));if(trace.length<2)return;
  routeEdit(r=>{if(!r.anchors.length)r.anchors.push(trace[0]);const from=r.anchors.at(-1);
    r.anchors.push(trace.at(-1));r.legs.push({mode:'point',points:[from,...(metres(from,trace[0])===0?trace.slice(1):trace)]});},r=>[r.legs.length-1]);}
let suppressClickUntil=0;
function installMapDrawing(scene,available,terrainGhost){
  const box=scene.getContainer(),canvas=scene.getCanvas(),events=new AbortController(),opts={capture:true,signal:events.signal};
  let press=null,stroke=null,pan=null,suppressClick=false,hold=null;
  const cancelHold=()=>{clearTimeout(hold?.timer);hold=null;};
  const location=e=>{const r=canvas.getBoundingClientRect(),{lat,lng}=scene.unproject([e.clientX-r.left,e.clientY-r.top]);return {lat,lng};};
  const ghost=terrainGhost||(points=>{const data={type:'LineString',coordinates:points.map(p=>[p.lng,p.lat])},src=scene.getSource('trace-ghost');
    if(src)src.setData(data);else{scene.addSource('trace-ghost',{type:'geojson',data});scene.addLayer({id:'trace-ghost',type:'line',source:'trace-ghost',paint:{'line-color':doc.color||'#274e3c','line-width':4,'line-dasharray':[.5,1.5]}});}});
  const reset=(swallow=true)=>{cancelHold();if(stroke&&terrainGhost)terrainGhost([]);else if(stroke&&scene.getSource('trace-ghost')){scene.removeLayer('trace-ghost');scene.removeSource('trace-ghost');}
    if(pan||stroke)suppressClick=swallow;press=stroke=pan=null;box.classList.remove('hand-panning');};
  const valid=()=>available()&&traceMode()&&!routingBusy&&stillTarget(stroke.target,doc);
  window.addEventListener('routechange',()=>{if(stroke&&!valid())reset();},opts);
  window.addEventListener('keydown',e=>{
    if(e.key==='Escape'){reset();return;}
    if(e.code==='Space'&&!e.metaKey&&!e.ctrlKey&&!e.altKey&&box.matches(':hover')&&!document.activeElement?.closest('input,textarea,select,[contenteditable]')){
      e.preventDefault();box.classList.add('space-pan');}},opts);
  window.addEventListener('keyup',e=>{if(e.code==='Space'&&box.classList.contains('space-pan')){e.preventDefault();box.classList.remove('space-pan');}},opts);
  window.addEventListener('blur',()=>{reset();box.classList.remove('space-pan');},{signal:events.signal});
  // Catch hand pans before markers or line bends see the press, even with a menu button focused.
  window.addEventListener('pointerdown',e=>{reset();if(!box.contains(e.target)||!e.isPrimary)return;suppressClick=false;suppressClickUntil=0;
    if(e.target.closest('.maplibregl-ctrl,.maplibregl-popup'))return;
    if(e.pointerType==='mouse'&&(e.button===1||(e.button===0&&box.classList.contains('space-pan')))){
      e.preventDefault();e.stopPropagation();pan=e;box.classList.add('hand-panning');window.dispatchEvent(new Event('map-focus'));}},opts);
  box.addEventListener('pointerdown',e=>{if(e.isPrimary&&!e.defaultPrevented&&e.button===0&&!e.shiftKey&&!e.ctrlKey&&!e.metaKey&&
    (e.target===canvas||e.target.closest('.maplibregl-marker')?.querySelector('.route-point.finish')))press=e;},opts);
  // MapLibre's preventDefault reserves this single press without disabling dragPan or the next two-finger gesture.
  // A route-hit handler gets first refusal for line bends. Native clicks still handle short taps, including on Finish.
  const start=e=>{const down=press;press=null;if(!down||e.defaultPrevented||e.points?.length>1||!available()||!traceMode()||routingBusy)return;
    e.preventDefault();const finish=down.target!==canvas;
    stroke={down,target:editTarget(doc),points:[finish?editorAnchors().at(-1):location(down)],x:down.clientX,y:down.clientY,drawn:false,min:finish&&down.pointerType==='touch'?8:12};};
  // Trace and bend reserve touchstart, which disables MapLibre's normal iOS long-press timer.
  const touchStart=e=>{start(e);cancelHold();
    if(!e.defaultPrevented||e.points.length!==1||e.originalEvent.target!==canvas)return;
    const {clientX,clientY}=e.originalEvent.touches[0];
    hold={clientX,clientY,timer:setTimeout(()=>{reset();suppressHoldClick();
      scene.fire('contextmenu',{point:e.point,lngLat:e.lngLat,originalEvent:e.originalEvent,preventDefault:()=>e.preventDefault()});},500)};
  };
  scene.on('mousedown',start);scene.on('touchstart',touchStart);
  const sample=(e,release=false)=>{const s=stroke,d=Math.hypot(e.clientX-s.x,e.clientY-s.y);if(!d||(!release&&d<3))return;
    s.x=e.clientX;s.y=e.clientY;s.points.push(location(e));s.drawn||=Math.hypot(s.x-s.down.clientX,s.y-s.down.clientY)>=s.min;if(s.drawn&&!release)ghost(s.points);};
  window.addEventListener('pointermove',e=>{if(hold&&Math.hypot(e.clientX-hold.clientX,e.clientY-hold.clientY)>6)cancelHold();
    if(pan?.pointerId===e.pointerId){scene.panBy([pan.clientX-e.clientX,pan.clientY-e.clientY],{duration:0});pan=e;}
    else if(stroke?.down.pointerId===e.pointerId){if(valid())sample(e);else reset();}},opts);
  const end=e=>{cancelHold();press=null;if(pan?.pointerId===e.pointerId)return reset();if(stroke?.down.pointerId!==e.pointerId)return;
    if(e.type==='pointercancel'||!valid())return reset();sample(e,true);const {points,drawn}=stroke;reset(drawn);if(drawn)appendTrace(points);};
  window.addEventListener('pointerup',end,opts);window.addEventListener('pointercancel',end,opts);
  box.addEventListener('click',e=>{if(suppressClick&&e.detail!==0){e.preventDefault();e.stopImmediatePropagation();}},opts);
  return ()=>{reset();events.abort();scene.off('mousedown',start);scene.off('touchstart',touchStart);};
}
installMapDrawing(map._ml,()=>map._loaded&&!document.body.classList.contains('is-3d')&&!map._popup);
function startBend(e,i){
  if(!planVisible()||routingBusy||e.button>0||document.body.classList.contains('bending'))return;e.preventDefault();e.stopPropagation();
  const routing=displayedRouting(doc),held=legSelection(routing,[i]),a=routing.anchors[i],b=routing.anchors[i+1],x0=e.clientX,y0=e.clientY;let moved=false,last=null,ghost=null,pin=null;
  map.dragging.disable();document.body.classList.add('bending');try{e.target.setPointerCapture(e.pointerId);}catch{}
  const move=ev=>{if(ev.pointerId!==e.pointerId)return;if(!moved&&Math.hypot(ev.clientX-x0,ev.clientY-y0)<6)return;moved=true;last=map.mouseEventToLatLng(ev);const ll=[[a.lat,a.lng],last,[b.lat,b.lng]];
    if(!ghost){ghost=L.polyline(ll,{color:'#173e36',weight:3,dashArray:'6 6',interactive:false}).addTo(map);pin=L.marker(last,{interactive:false,icon:L.divIcon({className:'route-point-hit',html:'<span class="route-point"></span>',iconSize:[44,44],iconAnchor:[22,22]})}).addTo(map);}
    else{ghost.setLatLngs(ll);pin.setLatLng(last);}};
  const changed=()=>{if(!planVisible()||!held.current(displayedRouting(doc)))cleanup();};
  const cleanup=()=>{window.removeEventListener('routechange',changed);document.removeEventListener('pointermove',move);document.removeEventListener('pointerup',up);document.removeEventListener('pointercancel',cancel);map.dragging.enable();document.body.classList.remove('bending');ghost?.remove();pin?.remove();};
  const cancel=ev=>{if(ev.pointerId===e.pointerId)cleanup();};
  const up=ev=>{if(ev.pointerId!==e.pointerId)return;cleanup();
    if(moved&&last&&planVisible()&&held.current(displayedRouting(doc))){suppressClickUntil=Date.now()+400;routeEdit(r=>splitLeg(r,i,{lat:last.lat,lng:last.lng}),()=>[i,i+1],{pinned:[i+1]});}
    // A tap (no drag) on a segment selects it: the action bar offers edits to that selection.
    else if(!moved&&ev.type==='pointerup'&&planVisible()&&held.current(displayedRouting(doc))){suppressClickUntil=Date.now()+400;selectLegs([i]);}};
  window.addEventListener('routechange',changed);document.addEventListener('pointermove',move);document.addEventListener('pointerup',up);document.addEventListener('pointercancel',cancel);
}
// Edits made on the 3D map run through the same code as on the 2D map.
window.addEventListener('route-edit-3d',e=>{const {type,index,point}=e.detail||{};if(!point||!Number.isFinite(point.lat)||!Number.isFinite(point.lng))return;
  if(type==='tap')map.fire('click',{latlng:L.latLng(point.lat,point.lng)});
  else if(!planVisible()||routingBusy)return;
  else if(type==='anchor-menu'&&editorAnchors()[index]){const closed=loopClosed();selectLegs(adjacentLegs(index,editorAnchors().length-1,closed),index);anchorMenu(index,editorAnchors()[index],{closed,show:e.detail.show});}
  else if(type==='waypoint-menu'&&doc.checkpoints[index])waypointMenu(index,doc.checkpoints[index],e.detail.show);
  else if(type==='move'&&editorAnchors()[index]){if(index===0&&loopClosed())moveLoopStart(point);else moveAnchor(index,point);}
  else if(type==='bend'&&displayedRouting(doc).legs[index]&&!routingBusy)routeEdit(r=>splitLeg(r,index,point),()=>[index,index+1],{pinned:[index+1]});
  else if(type==='leg-select'&&displayedRouting(doc).legs[index])selectLegs([index]);
  else if(type==='checkpoint'&&doc.checkpoints[index]){remember();Object.assign(doc.checkpoints[index],{lat:point.lat,lng:point.lng});render();}});
let lens=null,pointPopup=null;
function editorAnchors(){return doc.routing?.anchors||(doc.points.length>500?[doc.points[0],doc.points.at(-1)]:doc.points);}
function pickUp(marker,p,{move,drop}){
  holdMapPoint(map,marker,p,()=>{
    lens??=loupe(map._ml,()=>{const a=editorAnchors();return [...(loopClosed()?a.slice(0,-1):a),...doc.checkpoints];});
    return {lens,move,drop:to=>{if(planVisible()&&!routingBusy)drop(to);else{marker.setLatLng(p);move?.(null);}}};});}
// On a desktop a right-click on a point opens its menu, as a tap does. A touch hold is a drag (holdToMove), never a menu.
function onRightClick(el,open){el.addEventListener('contextmenu',e=>{e.preventDefault();e.stopPropagation();if(e.pointerType!=='touch')open();});}
function closePointMenu(){pointPopup?.remove();pointPopup=null;}
function paintUndo(){availability($('undo'),routingBusy?'Wait for the route calculation to finish.':!history.length?'There are no edits to undo.':!planVisible()?'Open the planner to undo an edit.':'');
  availability($('redo'),routingBusy?'Wait for the route calculation to finish.':!future.length?'There is nothing to redo.':!planVisible()?'Open the planner to redo an edit.':'');}
window.addEventListener('sheetstate',()=>{paintUndo();if(!planVisible())closePointMenu();});
const MENU_ICONS={edit:'<path d="M4 20h4L19 9l-4-4L4 16v4z"/>',together:'<circle cx="9" cy="8" r="3"/><path d="M3 19c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5"/><circle cx="17" cy="9" r="2.5"/><path d="M16 13.7c2.8.3 5 2.2 5 5.3"/>',
  suggest:'<path d="M4 5h16v11H9l-5 4V5z"/><path d="M8 10h8M8 13h5"/>',details:'<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',drive:'<path d="M5 16V11l2-5h10l2 5v5"/><path d="M3 16h18v3H3z"/><circle cx="7.5" cy="13" r="1"/><circle cx="16.5" cy="13" r="1"/>'};
function activeWeatherRoute(){return !viewedActivity&&(planVisible()||canonical(doc).points.length>0)&&(!focusItem||(!focusItem.activity&&focusItem.item.id===doc.id))?doc:null;}
// `target`: what the card was opened on, when that has a time of its own: {start:true} (the route's first point: the
// hike's start time) or {waypoint} (that waypoint's target time). A plain map point has none, so no "Set as…" button.
let menuTarget=null;
function forecastAt(p,close,target){
  const route=activeWeatherRoute(),editable=()=>target&&route&&(!route.sharedBy||route.canEdit||route.canSuggest&&target.waypoint);
  return pointForecast(api,p,temperature?.activeTime(),editable()?time=>{
    if(route!==activeWeatherRoute()||!editable())return toast('Reopen route to set times.');
    if(target.waypoint&&!route.checkpoints.includes(target.waypoint))return toast('Waypoint changed. Open it again.');
    if(routingBusy)return toast('Wait for the current route calculation.');
    close();remember();if(target.waypoint)target.waypoint.targetTime=time;else route.startTime=time;render();
    if(!planVisible())window.dispatchEvent(new CustomEvent('show-plan'));
  }:null,target?.waypoint?'Set as this waypoint’s time':'Set as hike start time',{collapsed:planVisible()});// editing: weather folded
}
function menu(at,items,show){closePointMenu();const target=menuTarget;menuTarget=null;const box=document.createElement('div');box.className='point-menu'+(items.length&&items.every(i=>i[3])?' icon-menu':'');
  for(const [label,primary,fn,icon,shortLabel=label] of items){const b=document.createElement('button');b.type='button';b.className='pm-action'+(primary?' primary':'');
    if(icon&&box.classList.contains('icon-menu')){
      b.innerHTML=`<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${MENU_ICONS[icon]||''}</svg>`;
      b.append(shortLabel);b.setAttribute('aria-label',label);b.title=label;}
    else b.textContent=label;b.onclick=()=>{closePointMenu();fn();};box.append(b);}
  const card=document.createElement('div');card.className='forecast-menu';card.append(forecastAt(at,closePointMenu,target),box);
  pointPopup=show?show(at,card):L.popup().setLatLng([at.lat,at.lng]).setContent(card).openOn(map);}
// A route point's menu. Make waypoint marks a waypoint right on the point; the point itself stays, so the route keeps its
// shape. The start closes the route (a loop, or an out & back when the way back retraces the way out), or opens a loop again.
function singleImportedLeg(){const leg=doc.routing?.legs[0];
  return editorAnchors().length===2&&(!doc.routing||(leg?.mode==='point'&&leg.points.length>2));}
function anchorMenu(i,p,{closed,show}){menuTarget=i===0&&!doc._editing?{start:true}:null;// a co-planning line's first point is not the hike's start
  const d=doc,a=editorAnchors(),still=fn=>()=>{const now=editorAnchors()[i];if(planVisible()&&!routingBusy&&doc===d&&now?.lat===p.lat&&now?.lng===p.lng)fn();};
  const makeWaypoint=['⚑ Make waypoint',false,still(()=>{if(doc.checkpoints.some(c=>distance([c,p])<2))return toast('There is already a waypoint here.');remember();doc.checkpoints.push({id:waypointId(),lat:p.lat,lng:p.lng,name:`Waypoint ${doc.checkpoints.length+1}`});render();})];
  if(i===0&&closed){const last=a.length-1,closing=a[last];return menu(p,[['Open the loop',true,still(()=>{const now=editorAnchors();if(loopClosed()&&now.length===last+1&&now[last]===closing)deleteAnchor(last,{keepWaypoints:true});})],...(joinedWaypoints(p).length?[]:[makeWaypoint])],show);}
  // The two ends of an imported track share one leg. Removing either would discard the whole track.
  // A route point that is also a waypoint: removing the waypoint keeps the point; removing the point takes both.
  const joined=joinedWaypoints(p).length>0,waypointItem=joined?['Remove waypoint',false,still(()=>{const at=joinedWaypoints(p);remember();doc.checkpoints=doc.checkpoints.filter(c=>!at.includes(c));render();})]:makeWaypoint;
  // On a waypoint, the point can go on its own (the waypoint stays where it is), or both together.
  const remove=singleImportedLeg()?[]:joined?[['Remove point',false,still(()=>deleteAnchor(i,{keepWaypoints:true}))],['Remove point & waypoint',false,still(()=>deleteAnchor(i))]]:[['Remove point',false,still(()=>deleteAnchor(i))]];
  menu(p,[...(i===0&&!closeLoopReason()?[['↻ Close the loop',true,still(closeRoute)]]:[]),[waypointItem[0],!joined&&!(i===0&&!closeLoopReason()),waypointItem[2]],...remove,...(i===0&&!doc._editing?[['Driving directions to the trailhead',false,()=>driveTo(p)]]:[])],show);}
// A waypoint's menu. Make route point adds a route point there (the route re-snaps through it); the waypoint stays.
function waypointMenu(i,p,show){menuTarget={waypoint:p};const d=doc,still=fn=>()=>{if(planVisible()&&!routingBusy&&doc===d&&doc.checkpoints[i]===p)fn();};
  menu(p,[['Make route point',true,still(()=>{if(!(doc.routing?.legs.length??(doc.points.length>1)))return addAnchor({lat:p.lat,lng:p.lng},undefined,{guided:false});
    let leg;const pinned=[];routeEdit(r=>{leg=insertRoutePoint(r,p);pinned.push(leg+1);},()=>[leg,leg+1],{pinned});})],
    ['Remove waypoint',false,still(()=>{remember();doc.checkpoints.splice(i,1);render();})]],show);}
async function deleteAnchor(i,{keepWaypoints=false}={}){if(routingBusy)return toast('Wait for the current route calculation.');
  const from=editorAnchors()[i];let legs=[];
  await routeEdit(r=>{legs=removeAnchor(r,i);},()=>legs,{carry:[[from,null]],keepWaypoints});}
// While a route point is dragged, dashed lines from its neighbours follow it: where the route will go once it is dropped.
let anchorGhost=null;
function dragGhost(anchors,i,at){if(!anchors){anchorGhost?.remove();anchorGhost=null;return;}
  const lines=[anchors[i-1],anchors[i+1]].filter(Boolean).map(n=>[[n.lat,n.lng],[at.lat,at.lng]]);
  if(!anchorGhost)anchorGhost=L.polyline(lines,{color:'#173e36',weight:3,opacity:.7,dashArray:'6 6',interactive:false}).addTo(map);else anchorGhost.setLatLngs(lines);}
// A dragged point is a deliberate placement: it stays exactly where it was dropped, not on the nearest street.
// ---- Closing a route ----
const loopClosed=()=>{const a=editorAnchors();return a.length>2&&metres(a[0],a.at(-1))<1;};
async function moveLoopStart(p){if(routingBusy)return render();const last=editorAnchors().length-1,from=editorAnchors()[0];
  await routeEdit(r=>{r.anchors[0]={lat:p.lat,lng:p.lng};r.anchors[last]={lat:p.lat,lng:p.lng};},r=>[0,r.legs.length-1],{pinned:[0,last],carry:[[from,p]]});}
function closeLoopReason(){
  if(routingBusy)return 'Wait for the route calculation to finish.';
  if(doc.outAndBack)return 'Turn off Out & back to close a loop.';
  if(doc.points.length<2)return 'Add two route points to close a loop.';
  if(loopClosed())return 'The route is already closed.';
  return editorAnchors().length>=500?'Remove an anchor to make room for the closing point.':'';
}
async function closeRoute(){if(closeLoopReason())return;
  const original=doc,a=editorAnchors();
  const start=a[0],way=doc.points.slice();await addAnchor({lat:start.lat,lng:start.lng},undefined,{guided:false});if(doc!==original||doc.routing?.anchors.length!==a.length+1||!loopClosed())return;
  // The way back mostly retraces the way out: an out & back (the return follows the way out exactly), not a loop.
  if(!doc.canSuggest&&!doc._editing&&way.length<=ONE_WAY_LIMIT&&nearShare(doc.routing.legs.at(-1).points,way)>=.8){const previous=history.pop();if(previous){doc.points=previous.points;doc.routing=previous.routing;delete doc.outAndBack;}
    remember();doc.routing??=routingOf(doc);doc.outAndBack=true;render();return;}
  }
// Drawing in Snap mode, a traced stretch (a hand-drawn line of many points) beside the dragged point is snapped to the
// trail again: otherwise its interior stays put and only its end follows, a long straight jump (2026-12-01).
// Undo brings the traced line back. Straight Point Draw legs and the other drawing modes keep their shape.
async function moveAnchor(i,p){if(routingBusy)return render();const from=editorAnchors()[i],snapping=$('snap-mode').value==='snap';
  await routeEdit(r=>{r.anchors[i]={lat:p.lat,lng:p.lng};if(snapping)for(const j of [i-1,i]){const leg=r.legs[j];if(leg?.mode==='point'&&leg.points.length>2){leg.mode='snap';delete leg.offTrail;delete leg.rough;}}},r=>[i-1,i].filter(j=>j>=0&&j<r.legs.length),{pinned:[i],carry:[[from,p]]});}
// The waypoint's numbered pin, drawn on its route point so the two are one marker.
function joinedPin(p){const i=doc.checkpoints.findIndex(c=>metres(c,p)<1);return i<0?'':`<span class="checkpoint-marker joined" title="${escapeHtml(doc.checkpoints[i].name)}"><span>${i+1}</span></span>`;}
// Waypoints sitting on a route point (made from it with Make waypoint, or the point made from them).
function joinedWaypoints(p){return p?doc.checkpoints.filter(c=>metres(c,p)<1):[];}
// A rename or move can advance the draft's version only if it edited the same geometry the draft was based on.
window.addEventListener('item-renamed',e=>{const {id,activity,name,baseUpdatedAt,updatedAt,local}=e.detail||{};if(activity||doc.id!==id)return;doc.name=name;if(!local&&doc.updatedAt===baseUpdatedAt){const b=getSyncBase(doc);doc.updatedAt=updatedAt;phoneButton();if(b)setSyncBase(doc,{...b,name,updatedAt});}$('route-name').value=name;editSeq++;persistSoon();autosaveSoon();render();});
// Bulk delete / move from Select: the route open in the editor follows (a deleted draft is not saved back).
window.addEventListener('items-changed',e=>{const {deleted=[],updated=[]}=e.detail||{};
  if(doc.id&&deleted.includes(doc.id)){clearTimeout(autoTimer);autoTimer=null;loadDoc({name:'Untitled adventure',points:[],checkpoints:[]});$('route-name').value=doc.name;persist();render();return;}
  // The merge base moves with it (same content, new version), so a later merge still has a common version.
  const mine=updated.find(u=>u.id===doc.id);if(mine){if(doc.updatedAt===mine.baseUpdatedAt){const b=getSyncBase(doc);doc.updatedAt=mine.updatedAt;phoneButton();if(b)setSyncBase(doc,{...b,updatedAt:mine.updatedAt,...('folder' in mine?{folder:mine.folder}:{})});}if('folder' in mine)doc.folder=mine.folder;persist();render(false);}});
const keepPlanOpen=()=>{try{if(document.body.dataset.page==='plan')localStorage.setItem(planOpenKey,document.body.dataset.sheet||'peek');}catch{}};window.addEventListener('sheetstate',keepPlanOpen);
window.addEventListener('pagechange',()=>{try{if(document.body.dataset.page==='plan')keepPlanOpen();else localStorage.removeItem(planOpenKey);}catch{}
  // Off the Plan page (Navigate, My Content…): back to the route, so nothing outside planning sees your own line.
  if(doc._editing&&(currentTab!=='plan'||(document.body.dataset.page&&document.body.dataset.page!=='plan'))){unswap(doc);history=[];future=[];persist();}
  render(false);});

// Taps on empty map that do nothing (no route being edited): after two in a row, one tip on what to do instead.
const mapTapTip=()=>stuck(document.body.classList.contains('is-3d')?'tap-3d':'tap-map',document.body.classList.contains('is-3d')
  ?(matchMedia('(pointer: coarse)').matches?'Pan by dragging. Two fingers tilt.':'Drag to pan. ⌘-drag to tilt.')
  :'Choose a tool at top right.',showTip);
const terrainTip=firstTimeTip('terrain-gestures');
window.addEventListener('terrain-scene',async e=>{
  if(!e.detail)return;
  await window.firstMap?.uncovered;
  if(tools?.getScene3D()!==e.detail||!terrainTip.available())return;
  terrainTip.finish();
  showTip(touchDevice()?'Drag to pan. Use two fingers to tilt and rotate.':'Drag to pan. Right-drag to tilt and rotate.');
});
// Double-tap zooms in while you are just looking at the map; while editing, quick taps add points instead.
// Synced at the start of every touch or click, before MapLibre sees it, so it always matches the current mode.
const syncDoubleTapZoom=()=>map.doubleClickZoom[planVisible()?'disable':'enable']();
for(const t of ['touchstart','mousedown'])map.getContainer().addEventListener(t,syncDoubleTapZoom,{capture:true,passive:true});
// The second tap of a double tap only zooms: it doesn't count as another tap on the map (no tip, no menu).
let lastMapTap=null;const secondTap=e=>{const now=Date.now(),pt=map.latLngToContainerPoint(e.latlng),prev=lastMapTap;lastMapTap={at:now,pt};
  if(planVisible()||!prev||now-prev.at>350||Math.hypot(pt.x-prev.pt.x,pt.y-prev.pt.y)>30)return false;lastMapTap=null;return true;};
map.on('click',e=>{if(Date.now()<suppressClickUntil||heldRecently())return;if(secondTap(e))return;if(selected&&planVisible()){clearSelection();return;}// the first tap away lets go of the selection
  const p={lat:e.latlng.lat,lng:e.latlng.lng};if(tools?.onMapClick(p))return;
  // Editing: a tap clearly on your own line (closer to it than to what you are drawing) works on that line.
  if(planVisible()&&!routingBusy&&mode==='draw'){const end=lineEndAt(e.latlng);if(end&&doc._editing)return attachTo(end);
    if(end&&!myLine(end.line)){const a=end.line.routing.anchors,q=end.end==='start'?a[0]:a.at(-1);return bindRouteTo(end.line,{lat:q.lat,lng:q.lng});}const line=ownLineAt(e.latlng);if(line)return workOnLine(line);}
  // Not editing: a tap on a named point of interest opens its menu (bookmark it by name).
  if(!planVisible()&&!document.querySelector('.placing-tool')&&tools?.poiTap(e))return;
  // A tap on empty map closes a route or hike page (taps on a line open it instead: those never reach here).
  if(document.body.dataset.page==='detail'){window.dispatchEvent(new CustomEvent('close-detail'));return;}if(!planVisible()){mapTapTip();return;}
  // Points are added only while the route card is open: a stray tap on the map never starts a route.
if(routingBusy)return toast('Calculating walking route. Try again shortly.');if(mode==='draw')addAnchor(p);else addWaypointAt(p);});
function setMode(value){tools?.cancelDrawing();mode=value;
  $('mode-help').textContent=mode==='checkpoint'?say('Tap the map where the waypoint goes.'):
    $('snap-mode').value==='trace'?(touchDevice()?'Drag to trace. Use two fingers to move the map.':'Drag to trace. Hold Space and drag to move the map.'):touchDevice()
    ?'Tap the map to add points. Hold a point to move it. Long-press the map to add a waypoint.'
    :'Click to add points. Right-click for a waypoint.';render();}
function restoreEdit(previous){doc.points=previous.points;doc.checkpoints=previous.checkpoints;if(previous.routing)doc.routing=previous.routing;else delete doc.routing;if(previous.outAndBack)doc.outAndBack=true;else delete doc.outAndBack;
  for(const field of ['trip','permitEntry','entryDate','startTime'])if(previous[field])doc[field]=previous[field];else delete doc[field];delete doc.elevation;}
$('undo').onclick=()=>{if(routingBusy||!planVisible()||!history.length)return;closePointMenu();editSeq++;
  future.push(editableState(doc));restoreEdit(history.pop());render();};
$('redo').onclick=()=>{if(routingBusy||!planVisible()||!future.length)return;closePointMenu();editSeq++;
  history.push(editableState(doc));restoreEdit(future.pop());render();};
// Start over: clear the drawing but keep the name and settings. It is one undo step, so nothing is lost by accident.
function clearReason(){
  if(routingBusy)return 'Wait for the route calculation to finish.';
  if(!doc.points.length&&(doc._editing||!doc.checkpoints.length))return 'There are no points to clear.';
  if(lockedStretch({anchors:[],legs:[]}))return 'Someone else drew part of this. Only they or the owner can remove it.';
  return '';
}
$('clear-route').onclick=()=>{
  if(clearReason())return;
  if(doc._editing){remember();doc.points=[];doc.routing={anchors:[],legs:[]};delete doc.elevation;render();return;}
  remember();doc.points=[];doc.checkpoints=[];delete doc.routing;delete doc.outAndBack;delete doc.elevation;render();};
function outBackReason(){
  if(routingBusy)return 'Wait for the route calculation to finish.';
  if(doc.canSuggest)return 'Only the route owner or an editor can change this.';
  if(doc._editing)return 'Go back to the whole route to change Out & back.';
  if(!doc.outAndBack&&doc.points.length<2)return 'Draw the way out first.';
  if(!doc.outAndBack&&doc.points.length>ONE_WAY_LIMIT)return 'This route is too long to double for an out & back.';
  return '';
}
$('out-back').onclick=()=>{if(outBackReason())return;
  if(doc.outAndBack){remember();delete doc.outAndBack;if(doc.routing)doc.points=flatten(doc.routing);render();return;}
  // A loop or a route already drawn both ways would be doubled: the way out should end at the turnaround.
  remember();if(!doc.routing)doc.routing=routingOf(doc);doc.outAndBack=true;render();};
$('reverse').onclick=()=>{
  // An out & back already returns along itself: reversing would move the trailhead to the turnaround.
  if(doc.outAndBack)return toast('Disable out-and-back before reversing.');
  remember();doc.points=doc.points.slice().reverse();if(doc.routing){doc.routing.anchors.reverse();doc.routing.legs.reverse().forEach(l=>{const n=l.points.length;l.points.reverse();if(l.offTrail)l.offTrail=l.offTrail.map(([a,b])=>[n-1-b,n-1-a]).reverse();if(l.rough)l.rough=l.rough.map(([a,b])=>[n-1-b,n-1-a]).reverse();});}render();};
$('snap-mode').onchange=()=>{clearSelection();setMode('draw');};$('snap-existing').onclick=async()=>{const target=editTarget(doc);if($('snap-existing').disabled||!await ask({title:'Snap the existing route to trails?',message:'Every route segment will be recalculated along walkable trails.',confirm:'Recalculate'})||$('snap-existing').disabled||!stillTarget(target,doc))return;routeEdit(r=>r.legs.forEach(l=>l.mode='snap'),r=>r.legs.map((_,i)=>i));};
// Fit into the map area the sheet leaves visible: above it on phones (--sheet-visible), right of the 400 px panel on desktop.
function fit(points=doc.points,{animate=false,scene}={}){
  if(!points.length)return;
  window.dispatchEvent(new Event('map-focus'));
  const state=document.body.dataset.sheet,sheet=state==='full'?0:parseFloat(document.body.style.getPropertyValue('--sheet-visible'))||0;
  const side=matchMedia('(min-width: 700px)').matches&&state&&state!=='closed'?Math.round($('sidebar').getBoundingClientRect().right+28):55;
  const bounds=L.latLngBounds(points.map(p=>[p.lat,p.lng]));
  // Framing in 3D tips the camera to at most 55° so the line sits on the ground in view, not under a horizon of sky.
  if(scene)scene.fitBounds(bounds.toArray(),{padding:{left:side,top:120,right:55,bottom:55+sheet},pitch:Math.min(scene.getPitch(),55),bearing:scene.getBearing(),maxZoom:15,duration:animate?900:0});
  else map.fitBounds(bounds,{paddingTopLeft:[side,55],paddingBottomRight:[55,55+sheet],maxZoom:16,animate});
}
$('fit').onclick=()=>fit();$('zoom-in').onclick=()=>map.zoomIn();$('zoom-out').onclick=()=>map.zoomOut();$('north').onclick=()=>fit();
function panel(show){window.dispatchEvent(new CustomEvent('sheet',{detail:show?'open':'peek'}));}

// Your own line is only ever swapped in while planning: anywhere else (navigating, recording) the route is the route.
function switchTab(name){if(name!=='plan'&&doc._editing){unswap(doc);history=[];future=[];persist();}currentTab=name;if(viewedActivity){viewedActivity=null;fadeOverview();}syncHits();updateCursor();if(name==='plan')tools?.cancelDrawing();track.clearLayers();drawings.addTo(map);$('editor').hidden=name!=='plan';$('library').hidden=name!=='routes';$('activity-panel').hidden=name!=='activities';['plan','routes','activities'].forEach(n=>$(n+'-tab').classList.toggle('active',n===name));$('panel-title').textContent={plan:'Route',routes:'My Content',activities:'Record'}[name]||'';window.dispatchEvent(new CustomEvent('tabchange',{detail:name}));if(['plan','routes','activities'].includes(name))panel(true);if(name==='plan')render();}
$('plan-tab').onclick=()=>switchTab('plan');$('routes-tab').onclick=()=>{switchTab('routes');refresh({ifStale:true}).catch(e=>toast(e.message));};$('activities-tab').onclick=()=>{switchTab('activities');refresh().catch(e=>toast(e.message));};
// A new, empty route; the map stays where it is. Returns false if you chose to keep unsaved changes.
// Sharing from the editor: a route never saved (or only autosaved as a draft) is saved first, even with no points yet,
// so a live session can start before anyone has drawn. A lone point waits for its second (a route is 0 or 2+ points).
// "Send to phone" beside Share: only for your own route once it is saved (not a draft), and only on a computer.
function phoneButton(){$('plan-phone').hidden=!(doc.updatedAt&&!doc.draft&&!doc.grantId&&!doc.canSuggest&&!viewedActivity&&matchMedia('(min-width:700px) and (hover:hover) and (pointer:fine)').matches);}
const openingShare=new WeakSet();
function shareReason(){
  if(openingShare.has(doc))return 'Opening sharing options…';
  if(routingBusy)return 'Wait for the route calculation to finish.';
  if(removing.has(doc.id))return 'This route is being removed.';
  if(finishingRoutes.has(doc))return 'Waiting for the save to finish.';
  return (!doc.updatedAt||doc.draft)&&canonical(doc).points.length===1?'Add a second point to share.':'';
}
function paintShare(){
  const b=$('plan-share');b.hidden=!!(doc.grantId||doc.canSuggest||viewedActivity);
  availability(b,shareReason());
}
async function prepareShare(show){
  const d=doc;if(d.grantId||d.canSuggest||viewedActivity||shareReason())return;
  openingShare.add(d);paintShare();
  try{
    if(!d.updatedAt||d.draft){
      if(!$('route-name').value.trim())$('route-name').value=d.name?.trim()||'Untitled adventure';
      clearTimeout(autoTimer);autoTimer=null;await queueSave(false);
      if(!d.updatedAt||d.draft)return;
    }
    if(doc===d&&!d.grantId&&!d.canSuggest&&!routingBusy&&!removing.has(d.id))await show(d);
  }catch(e){toast(e.message);}finally{openingShare.delete(d);paintShare();}
}
async function newRoute(){if(!await confirmReplace('Start a new route?','Start'))return false;loadDoc({name:'Untitled adventure',points:[],checkpoints:[]});switchTab('plan');return true;}
// Your own copy of a mapped trail (search → trail → Edit): a new, unsaved route with the trail's geometry and anchors to
// move. It is kept as a draft in this browser and saved like any route.
async function editCopy({name,points,routing}){if(!routing||!points?.length)return false;if(!await confirmReplace(`Start a new route from “${name}”?`,'Start'))return false;
  loadDoc({name,points,routing,checkpoints:[]});switchTab('plan');setMode('draw');render();fit();persistSoon();return true;}
$('route-name').oninput=()=>{if(doc.canSuggest){$('route-name').value=doc.name;return;}doc.name=$('route-name').value;editSeq++;persistSoon();autosaveSoon();};
// Saves always PUT to a client-chosen id, so a retry after a dropped
// connection updates the same route instead of creating a duplicate.
// ---- Drafts: a new route saves itself to the server (marked draft) once it has 3 points, so closing it is safe ----
let autoSeq=-1,autoTimer=null,autoDoc=null,identityOk=false,myLogin='';
// The edit count when the open route last matched its saved version (opened from the server or just saved). Anything
// else (a restored draft, any later edit) counts as unsaved work, which another person's save never replaces.
let cleanSeq=-1;
const writes=new Map(),removing=new Set(),pendingAuto=new WeakMap(),finishingRoutes=new WeakSet(),conflicted=new WeakSet();
// A conflict can arrive after another route has taken the single editor draft slot.
const copiesKey=storageKey('route-crafter-conflict-copies');let conflictCopies=[];
try{conflictCopies=JSON.parse(localStorage.getItem(copiesKey)||'[]');}catch{}
function keepCopies(){try{localStorage.setItem(copiesKey,JSON.stringify(conflictCopies));}catch{toast('Browser storage is full. Save the local copy before closing this page.');}}
function forgetCopy(id){if(conflictCopies.some(c=>c.id===id)){conflictCopies=conflictCopies.filter(c=>c.id!==id);keepCopies();}}
// A route someone shared with you for editing saves only when you tap Save, never as an automatic draft in their library.
const autosavable=()=>identityOk&&!doc.grantId&&!removing.has(doc.id)&&!finishingRoutes.has(doc)&&!conflicted.has(doc)&&(doc.routing?.anchors?.length??doc.points.length)>=3&&doc.points.length>=2&&!(doc.updatedAt&&!doc.draft);
function autosaveSoon(){paintSave();liveSync();liveSaveSoon();paintPresence();if(currentTab!=='plan'||!autosavable()||editSeq===autoSeq)return;clearTimeout(autoTimer);autoDoc=doc;autoTimer=setTimeout(autosave,1500);}
function autosave(){autoTimer=null;if(doc!==autoDoc||!autosavable()||editSeq===autoSeq)return;
  queueSave(true).catch(e=>{if(e.status===409)toast(e.message);});}
// Leaving the editor saves the pending draft at once.
window.addEventListener('pagechange',()=>{if(autoTimer){clearTimeout(autoTimer);autosave();}});
// The version of the open route last seen on the server: the common starting point when someone else's save has to be
// combined with yours. Its updatedAt always equals the route's own; kept in this browser so a reload can still merge.
const baseOf=new WeakMap(),baseKey=storageKey('route-crafter-base');
function setSyncBase(d,v){baseOf.set(d,v);if(d===doc)try{localStorage.setItem(baseKey,JSON.stringify(v));}catch{}}
function getSyncBase(d){let b=baseOf.get(d);if(!b&&d===doc){try{b=JSON.parse(localStorage.getItem(baseKey)||'null');}catch{}}return b&&b.id===d.id&&b.updatedAt===d.updatedAt?b:null;}

// ---- Own lines. While you work on your own line, the editor's route IS that line: it is swapped into doc.routing and
// doc.points (the route's own line kept in doc._main), so every drawing tool works on it unchanged. canonical() gives
// the route as stored (what is saved, merged and compared); unswap()/swapIn() go between the two (route-edit.js). ----
const liveClient=crypto.randomUUID();
// Someone saved this route since your last save: combine their edits with yours (route-merge.js) and save the result on
// top of theirs. The same spot changed by both keeps yours, and they are told. Returns null when it cannot (no common
// version, or a join that would not follow a trail), and the caller falls back to asking.
async function mergeSave(original,theirs,put){
  let base=getSyncBase(original),restarts=0;if(!base)return null;
  for(let tries=0;tries<3;tries++){
    // An edit being calculated works on the route as it was: let it finish first, and hold new ones while merging, or it
    // would land on the pre-merge route and the next save would undo the other person's changes.
    if(original===doc)while(routingBusy||pointDrag)await new Promise(r=>setTimeout(r,100));
    const before=editSeq,name=original===doc?$('route-name').value:original.name;
    const stored=canonical(original),mine={...Object.fromEntries(MERGED.map(k=>[k,stored[k]])),name};
    const m=mergeRoute(base,mine,theirs);
    // Both added points: past the 500-point limit the server would refuse it, so ask instead.
    if(m.doc.routing.anchors.length>500)return null;
    if(m.resnap.length){let off=false;const hold=original===doc;if(hold){routingBusy=true;render(false);}
      try{await calculate(m.doc.routing,m.resnap,snapLeg,null,{onOffTrail:o=>{if(o.none||o.unmapped)off=true;}});}catch{return null;}
      finally{if(hold){routingBusy=false;render(false);}}
      // A join that found no trail would be a straight line: never made silently, so ask instead.
      if(off)return null;if(m.doc.outAndBack&&flatten(m.doc.routing).length>ONE_WAY_LIMIT){delete m.doc.outAndBack;m.oneWay=true;}m.doc.points=routePath(m.doc.routing,!!m.doc.outAndBack);}
    // You kept editing while the join was calculated: start again from your latest edits.
    if(original===doc&&editSeq!==before){if(restarts++<10)tries--;continue;}
    // Show the combined route, then save it on top of their version. Undo starts afresh: stepping back past their version
    // would quietly take their saved changes out again with your next save.
    if(original===doc){history=[];future=[];editSeq++;}
    const line=unswap(original);
    for(const k of MERGED)if(m.doc[k]===undefined)delete original[k];else original[k]=structuredClone(m.doc[k]);
    // Back to your own line if you were on it (unless it was removed meanwhile).
    if(line&&!swapIn(original,line)&&original===doc)toast('Your own line was removed from this route.');
    // The route here is now their version plus your edits: their version is the common base from here on, so a save that
    // fails for any reason merges correctly next time (and never mistakes their changes for clashes).
    original.updatedAt=theirs.updatedAt;original.editedBy=theirs.editedBy;setSyncBase(original,structuredClone(theirs));base=theirs;
    delete original.elevation;if(m.oneWay)toast('Together your edits make the way out too long to double, so this route is one way again.');if(original===doc){$('route-name').value=original.name;render(false);}
    const over=m.overlaps&&theirs.editedBy&&theirs.editedBy!==myLogin?{overrode:theirs.editedBy,overrodeCount:m.overlaps}:{};
    // The edit count this save covers is taken before it is sent: anything edited while it travels is still unsaved.
    const seq=editSeq;
    try{return {saved:await put(theirs.updatedAt,over),seq,overlaps:m.overlaps,lost:m.lost,theirs};}
    catch(e){if(e.status!==409||!e.body?.current){e.seq=seq;throw e;}base=theirs;theirs=e.body.current;}
  }
  return null;
}
function queueSave(draft,{live=false,force=false}={}){
  const original=doc,queuedSeq=editSeq;original.id||=crypto.randomUUID();const id=original.id;
  if(!original.updatedAt)original.createId||=crypto.randomUUID();
  persist();if(draft)original.name||='Untitled adventure';
  if(draft)pendingAuto.set(original,queuedSeq);else if(!live){pendingAuto.delete(original);finishingRoutes.add(original);}
  // Wait only for writes to this route. Read its latest edits and acknowledged version when our turn comes.
  let sentSeq=null;
  const run=(writes.get(id)||Promise.resolve()).catch(()=>{}).then(async()=>{
    if(removing.has(id)||original.id!==id||draft&&(pendingAuto.get(original)!==queuedSeq||conflicted.has(original)||original.updatedAt&&!original.draft))return;
    // A live save sends only what changed since the last one, and never a route waiting on a conflict.
    if(live&&(original!==doc||editSeq===cleanSeq||!force&&sentSuggestion?.get(original)===editSeq||conflicted.has(original)||!original.updatedAt))return;
    pendingAuto.delete(original);
    if(original===doc)original.name=$('route-name').value||(draft?'Untitled adventure':'');
    let seq=original===doc?editSeq:queuedSeq;const isNew=!original.updatedAt||original.draft;sentSeq=seq;
    // A route shared with you for editing is saved into its owner's library, always against the version you opened.
    const grant=original.grantId,{updatedAt}=original;
    const bodyOf=()=>{const {updatedAt:_u,createId:_c,draft:_,distance:__,elevation:_e,...b}=canonical(original);return unshare(b);};
    // Someone who may only suggest sends their version as a suggestion (never into the route itself).
    const suggest=!!(grant&&original.canSuggest);
    const put=(version,extra={})=>suggest?api(`collab/${grant}/proposal`,'POST',{baseUpdatedAt:version,routing:canonical(original).routing||routingOf(canonical(original)),checkpoints:original.checkpoints}):grant?api('collab/'+grant,'PUT',{...bodyOf(),...extra,clientId:liveClient,baseUpdatedAt:version}):api('routes/'+id,'PUT',{...bodyOf(),...extra,...(acceptedFrom?.get(original)?.size?{acceptedFrom:[...acceptedFrom.get(original)]}:{}),clientId:liveClient,...(draft?{draft:true}:{}),...(version?{baseUpdatedAt:version}:{createId:original.createId})});
    let saved,merged;try{const first=await put(updatedAt);saved=first.createVersion?await put(first.createVersion):first;}catch(e){
      if(removing.has(id))return;
      // No longer shared with you for editing (revoked, view-only now, or deleted): keep your edits as your own copy.
      if(grant&&e.status===403){const fresh=await api('collab/'+grant).catch(()=>null);if(fresh&&(!!fresh.canEdit!==!!original.canEdit||!!fresh.canSuggest!==!!original.canSuggest)){syncEditorRole(original,fresh);
        toast(fresh.canEdit?'You can now change this route directly; your changes save as usual.':'You can now suggest changes to this route; its owner accepts them.');if(original===doc)setTimeout(()=>liveSaveSoon(true),0);return;}}
      if(grant&&e.status===404)e.body={...e.body,deleted:true,unshared:true};
      else if(e.status!==409)throw e;
      const theirs=e.body?.current;
      // Someone saved meanwhile: combine their edits with yours rather than choosing between them.
      if(theirs&&!e.body?.deleted&&!original.createId){try{merged=await mergeSave(original,theirs,put);}catch(retry){if(retry.status!==409&&retry.status!==404)throw retry;if(grant&&retry.status===404)retry.body={...retry.body,deleted:true,unshared:true};e=retry;}
        if(merged){saved=merged.saved;seq=merged.seq;}}
      // Set off by the owner's save (not by anything done here): a suggestion that cannot be merged now is left as it is.
      if(!saved&&force&&original.canSuggest){toast('The route changed. Edit your suggestion to send it again.');return;}
      if(!saved){
      conflicted.add(original);
      if(!draft&&theirs&&!e.body?.deleted&&original===doc&&await ask({title:`Replace “${theirs.name}”?`,message:grant||theirs.editedBy?`${e.message} Replace that version with your edits, or keep your edits as a separate copy.`:'Changed elsewhere. Replace it, or keep yours as a copy?',confirm:'Replace',cancel:'Keep copy'})){
        // Replace overwrites the route with yours, but other people's own lines stay theirs, exactly as they are now.
        {const on=unswap(original),solo=l=>l.routing.legs.every(g=>(g.by||l.by)===myLogin)&&l.by===myLogin,own=(original.lines||[]).filter(solo);original.lines=[...(theirs.lines||[]).filter(l=>!solo(l)),...own];
          if(!original.lines.length)delete original.lines;if(on)swapIn(original,on);}
        try{saved=await put(theirs.updatedAt);}catch(retry){if(retry.status!==409)throw retry;e=retry;}
      }
      if(!saved){
        if(draft&&original===doc&&!e.body?.deleted){toast(e.message+' Your edits are kept. Tap Save to resolve the conflict.');return;}
        if(e.body?.deleted&&!grant){tools?.cacheRoute(id,null).catch(()=>{});routes=routes.filter(r=>r.id!==id);libraryAt=0;libraryRevision++;}
        // The copy is yours: a new id in your own library, no longer tied to the shared route.
        // A copy of your own is the route as you had it, with your own lines (unfinished work too); never other people's.
        {const on=unswap(original),own=ownCopyLines(original,myLogin);if(own.length)original.lines=own;else delete original.lines;if(on&&original===doc){history=[];future=[];}}
        original.id=crypto.randomUUID();delete original.createId;delete original.updatedAt;delete original.draft;unshare(original);liveGone.delete(original);
        original.name=((original===doc?$('route-name').value:original.name)+' (my copy)').slice(0,120);
        const reason=e.body?.unshared?'This route is no longer shared with you for editing.':e.body?.deleted?'This route was deleted.':grant?'Someone else saved this route.':'This route changed on another device.';
        if(original===doc){$('route-name').value=original.name;persist();toast(reason+' Your edits are an unsaved copy. Tap Save to keep it.');}
        else{conflictCopies.push(original);toast(reason+' Your edits are in My Content as a local copy.');keepCopies();}
        renderLibrary();return;
      }
      }
    }
    // A suggestion went to the owner: the route is unchanged, so nothing here is acknowledged as saved; the status says sent.
    refusedSave.delete(original);
    if(suggest){sentSuggestion.set(original,seq);if(!saved?.proposal&&original===doc&&seq===editSeq)cleanSeq=seq;if(original===doc)paintPresence();if(!live)toast(merged?`Suggestion sent, on top of ${merged.theirs.editedByName||'the owner'}’s latest changes.`:`Suggestion sent to ${original.sharedByName||original.sharedBy}`);return;}
    acceptedFrom?.delete(original);
    // The snap that is still calculating holds this object. Only merge the acknowledgement.
    original.updatedAt=saved.updatedAt;original.editedBy=saved.editedBy;delete original.createId;if(draft||grant&&saved.draft)original.draft=true;else delete original.draft;conflicted.delete(original);
    setSyncBase(original,structuredClone(saved));
    if(original._editing){adoptAuthors(original._main?.routing,saved.routing);adoptAuthors(original.routing,saved.lines?.find(l=>l.id===original._editing)?.routing);}
    else adoptAuthors(original.routing,saved.routing);
    if(original===doc){autoSeq=seq;cleanSeq=seq;persist();paintPermits();}
    // A shared route stays in its owner's library (listed under Shared), not in yours.
    forgetCopy(id);if(!grant)routes=[saved,...routes.filter(r=>r.id!==id)];if(id!==doc.id)drawSaved();renderLibrary();
    if(merged){const who=merged.theirs.editedByName||(merged.theirs.editedBy?await nameOf(merged.theirs.editedBy):'someone');
      if(merged.overlaps)toast(`You and ${who} changed the same part of the route at once; your change was kept.`);
      else if(merged.lost)toast(`${who} moved a point at the end of a leg you rerouted, so that leg follows their point now.`);
      else if(!live)toast(`Saved, together with ${who}’s changes.`);}
    if(!draft&&!live&&!removing.has(id)){refresh().catch(()=>{});if(!merged)toast(grant?`Saved to ${original.sharedByName||original.sharedBy}’s route.`:isNew?'Route saved.':'Route changes saved.');
      /* Saving keeps you editing (2026-11-20: editing ends only with ×). */}
  // Refused by the server (not allowed, or not valid): sending the same again would only be refused again. Remembered
  // with the edit it was, so it is not sent again by itself, and the route offers the way back (Revert).
  }).catch(e=>{if([400,403,413].includes(e?.status)&&sentSeq!==null)refusedSave.set(original,e.seq??sentSeq);throw e;
  }).finally(()=>{if(writes.get(id)===run)writes.delete(id);if(!draft&&!live)finishingRoutes.delete(original);
    // A version that arrived while this save was under way is shown now, not at the next touch.
    if(original===doc){setTimeout(liveSync,0);paintSave();paintShare();paintPresence();}});
  writes.set(id,run);paintSave();paintShare();return run;
}
// ---- Live editing together. While a saved route is open, a live stream (lib/live.mjs) reports each new version the
// moment anyone saves it (a person you shared it with for editing, its owner, or your other device) and who else has it
// open. With others here, each finished edit saves within a second; their saves appear at once when you have nothing
// unsaved, and are combined with yours (mergeSave) when you do. Nothing is ever replaced without a merge or a question.
// `var`: render() reaches liveSync() through autosaveSoon(), and must never meet these before they are declared.
var memberNames=null,liveConn=null,liveTimer=null,focusTimer=null,lastFocus=null,presenceLayer=null,presenceLine=null,liveRetry=null,pointDrag=false;
// Nothing from elsewhere is applied while a point is being dragged: redrawing would drop the drag.
const settled=()=>!routingBusy&&!pointDrag&&!writes.has(doc.id);
// Invited people's names and colors, fetched once (again after a failure). memberInfo is the same list for drawing.
var memberInfo=new Map(),myColor=null,palette=[];
// The names arrive: redrawn (after any drag or calculation in progress, never interrupting it). Offline: tried again
// after 30 s, not on every redraw.
function members(){return memberNames??=api('members').then(l=>{memberInfo=new Map(l.map(m=>[m.login.toLowerCase(),{name:m.name||m.login,color:m.color}]));const redraw=()=>{if(pointDrag||routingBusy)return setTimeout(redraw,500);render(false);};redraw();return memberInfo;},()=>{setTimeout(()=>{memberNames=null;},30000);return new Map();});}
const nameOf=async login=>{if(login===myLogin)return 'your other device';return (await members()).get(login)?.name||login;};
// The color someone draws in on a shared route (null until known: the route's own color stands in). Asks for the
// member list once when an unknown person turns up; it redraws when it arrives.
// You, on your own screen, are always the route's own color (Settings › Your color is how others see you).
function colorOf(login){if(login===myLogin)return doc.color||'#274e3c';const m=memberInfo?.get(login);if(!m&&identityOk&&!memberNames)members();return m?.color||null;}
function livePath(d){return d.grantId?`collab/${d.grantId}`:`routes/${d.id}`;}
// Who drew a leg is the server's to say (it compares each save with the stored route). Here it is only shown sooner:
// a leg just drawn is yours, and after a save each leg takes the author the server recorded.
const legKeyOf=l=>JSON.stringify([l.mode,l.points.map(p=>[p.lat,p.lng])]);
function markNewLegs(before,after){if(!myLogin||!after)return;const old=new Set((before?.legs||[]).map(legKeyOf));for(const l of after.legs)if(!old.has(legKeyOf(l)))l.by=myLogin;}
function adoptAuthors(local,saved){if(!local||!saved?.legs)return;const by=new Map(saved.legs.map(l=>[legKeyOf(l),l]));for(const l of local.legs){const k=legKeyOf(l),s=by.get(k);if(s){if(s.by)l.by=s.by;else delete l.by;if(s.joined)l.joined=true;else delete l.joined;}}}
// While a route is planned together (drawn by more than one person, shared with you for editing, or someone else has it
// open), each leg's stretch of the route line and its author's color; otherwise null and the route keeps its own color.
// Colors are relative to whoever is looking: your own parts stay the route's color, other people's show in theirs.
function authorRanges(){
  const legs=doc.routing?.legs;if(!legs?.length)return null;
  const authors=new Set(legs.map(l=>l.by).filter(Boolean));if(authors.size<2&&!doc.grantId&&!others().length)return null;
  const out=[];let from=0;for(const l of legs){const to=from+l.points.length-1;out.push({from,to,color:l.by&&l.by!==myLogin?colorOf(l.by):null});from=to;}
  // Only when the legs are exactly the drawn line (they always are for a routed route).
  return from===doc.points.length-1?out:null;
}
function others(){return liveConn&&liveConn.doc===doc?liveConn.others:[];}
// Open, keep or close the stream for whatever route is open now. Called on every render: cheap when nothing changed.
// A stream that ended for good (the route was deleted, or is no longer shared with you) is not opened again for it.
var liveGone=new WeakSet(),liveFailures=0;// `var`, as above: render() can reach this first
// A save the server refused (queueSave): the route, and the edit count it was refused at.
var refusedSave=new WeakMap();
function liveWanted(){return identityOk&&doc.id&&doc.updatedAt&&!conflicted.has(doc)&&!liveGone?.has(doc)?livePath(doc):null;}
function liveSync(){
  const want=liveWanted();
  if(liveConn&&liveConn.doc===doc&&liveConn.path===want){
    // A version that arrived while an edit or save was under way, and was not merged by it: show it now.
    if(liveConn.stale&&settled()){const v=liveConn.stale;liveConn.stale=null;pullRemote(liveConn,v);}
    return;}
  if(liveConn){liveConn.source.close();liveConn=null;paintPresence();}
  if(!want||typeof EventSource!=='function'||liveRetry)return;
  const source=new EventSource(`/api/${want}/live?client=${liveClient}`),conn=liveConn={doc,path:want,source,others:[],stale:null,ended:false,down:false};
  const on=(type,fn)=>source.addEventListener(type,e=>{if(liveConn===conn)fn(JSON.parse(e.data));});
  on('hello',v=>{liveFailures=0;conn.down=false;paintPresence();pullRemote(conn,v);fetchSuggestions();});on('version',v=>pullRemote(conn,v));on('proposal',()=>fetchSuggestions());
  // Presence also brings each person's current name and color (a color changed in Settings shows at once).
  on('presence',list=>{conn.others=list;let changed=false;for(const o of list)if(!o.self&&o.color&&memberInfo.get(o.login)?.color!==o.color){memberInfo.set(o.login,{name:o.name,color:o.color});changed=true;}
    // Someone arrived, or the connection is back: what you changed meanwhile is saved now, not at your next touch.
    if(changed)render(false);else{paintPresence();if(!liveTimer)liveSaveSoon();}});
  on('gone',({reason})=>{conn.ended=true;liveGone.add(conn.doc);source.close();liveConn=null;paintPresence();
    toast(reason==='deleted'?'This route was deleted. Your edits stay here; Save keeps them as your own copy.':conn.doc.grantId?'No longer shared for editing. Save keeps your own copy.':'Live editing stopped for this route.');});
  // Lost connection (a server restart, a network change): who is here is unknown until it is back, so live saving pauses
  // and the route says so. The browser retries by itself; a refusal (a restart's 502, too many streams) ends it, so try
  // again after a while, waiting longer after each failure in a row.
  source.onerror=()=>{if(liveConn!==conn||conn.ended)return;conn.others=[];conn.down=true;paintPresence();
    if(source.readyState===2){liveConn=null;const wait=Math.min(60000,5000*2**Math.min(liveFailures++,4));
      liveRetry=setTimeout(()=>{liveRetry=null;liveSync();paintPresence();},wait);}};
}
// A new version on the server: show it at once if nothing here is unsaved; otherwise save ours, which merges.
function canSendLive(d){const stored=canonical(d);return (others().length||d.canSuggest)&&!conflicted.has(d)&&!(d.draft&&!d.grantId)&&(stored.points.length>=2||!stored.points.length&&!baseOf.get(d)?.points?.length)&&(d.routing?.anchors.length??0)<=500&&!!$('route-name').value.trim();}
async function mergeInLocally(conn,v){const open=conn.doc;if(!getSyncBase(open))return;let cur;try{cur=await api(livePath(open));}catch{return;}
  const base=getSyncBase(open);if(!base||open!==doc||!settled()||!(Date.parse(cur.updatedAt)>Date.parse(open.updatedAt))){if(open===doc)conn.stale=v;return;}
  const stored=canonical(open),m=mergeRoute(base,{...Object.fromEntries(MERGED.map(k=>[k,stored[k]])),name:$('route-name').value},cur);
  // A join to calculate would need the trail service and a save: left for your next save, which merges as usual (this
  // version is not shown until then).
  if(m.resnap.length)return;
  const line=unswap(open);for(const k of MERGED)if(m.doc[k]===undefined)delete open[k];else open[k]=structuredClone(m.doc[k]);if(line)swapIn(open,line);
  // Both changed the same part: shown merged, but the common version stays the older one, so your next save merges on
  // the server and both of you are told (as without this). Otherwise this version is the new common one.
  if(!m.overlaps&&!m.lost){open.updatedAt=cur.updatedAt;open.editedBy=cur.editedBy;setSyncBase(open,structuredClone(cur));}
  history=[];future=[];$('route-name').value=open.name;persist();render();}
async function pullRemote(conn,v){
  const open=conn.doc;if(open!==doc||!v?.updatedAt||v.updatedAt===open.updatedAt||Date.parse(v.updatedAt)<Date.parse(open.updatedAt))return;
  // This tab's own save coming back (only ever ours: the server never tells anyone another tab's id).
  if(v.client===liveClient&&v.editedBy===myLogin)return;
  if(v.overrode&&v.overrode===myLogin)toast(`${v.editedByName||'Someone'} changed the same part of the route you just edited, and their change was kept.`);
  // An edit, drag or save under way: a save merges with this version; otherwise it is shown when that ends.
  if(!settled()){conn.stale=v;return;}
  if(editSeq!==cleanSeq){if(open.canSuggest&&sentSuggestion?.get(open)===editSeq)queueSave(false,{live:true,force:true}).catch(()=>{});else if(canSendLive(open)&&refusedSave.get(open)!==editSeq)liveSaveSoon(true);else mergeInLocally(conn,v);return;}
  // A failed fetch is tried again shortly (the stream may stay healthy and never mention this version again).
  let cur;try{cur=await api(livePath(open));}catch{if(liveConn===conn){conn.stale=v;setTimeout(liveSync,5000);}return;}
  // Two fetches can finish out of order: never step back to a version older than the one shown.
  if(open===doc&&!(Date.parse(cur.updatedAt)>Date.parse(open.updatedAt)))return;
  if(open!==doc||editSeq!==cleanSeq||!settled()){if(open===doc&&editSeq!==cleanSeq)liveSaveSoon(true);else if(open===doc)conn.stale=v;return;}
  // Their version replaces the unchanged one here. Undo starts afresh: stepping back would take their changes out again.
  history=[];future=[];editSeq++;const line=unswap(open);for(const k of MERGED)if(cur[k]===undefined)delete open[k];else open[k]=structuredClone(cur[k]);
  if(line&&!swapIn(open,line))toast('Your own line was removed from this route.');
  open.updatedAt=cur.updatedAt;open.editedBy=cur.editedBy;if(cur.draft)open.draft=true;else delete open.draft;delete open.elevation;
  $('route-name').value=open.name;setSyncBase(open,structuredClone(cur));cleanSeq=autoSeq=editSeq;persist();render();
}
// With someone else here, a finished edit is saved within a second (always against the version it started from).
function liveSaveSoon(now=false){
  if(!others().length&&!doc.canSuggest||!doc.updatedAt||doc.draft&&!doc.grantId||editSeq===cleanSeq||sentSuggestion?.get(doc)===editSeq||refusedSave?.get(doc)===editSeq||conflicted.has(doc)||routingBusy||pointDrag)return;
  // Only a route the server would accept (as the Save button checks): a cleared route or name waits for Save.
  const stored=canonical(doc);if(!(stored.points.length>=2||!stored.points.length&&!baseOf.get(doc)?.points?.length)||(doc.routing?.anchors.length??0)>500||!$('route-name').value.trim())return;
  clearTimeout(liveTimer);const d=doc;liveTimer=setTimeout(()=>{liveTimer=null;if(d===doc)queueSave(false,{live:true}).catch(e=>toast(e.message));},now?0:600);
}
// Tell the others which point you just placed or moved, so they see where you are working (at most once a second).
function noteEdit(before){
  if(!liveConn||liveConn.doc!==doc||!doc.routing)return;const h=diff(before,doc.routing.anchors).hunks[0];if(!h)return;
  const p=doc.routing.anchors[Math.min(h.bs,doc.routing.anchors.length-1)];if(!p)return;lastFocus={lat:p.lat,lng:p.lng};
  if(focusTimer)return;const conn=liveConn;focusTimer=setTimeout(()=>{focusTimer=null;if(liveConn===conn&&lastFocus)api(`${conn.path}/presence`,'POST',{client:liveClient,focus:lastFocus}).catch(()=>{});},1000);
}
// Under the route name: who is editing live now, each in their color; with nobody else here, whose color is whose on a
// route drawn by several people. On the map, a ring in each person's color on the point they last touched.
function chip(text,color){const s=document.createElement('span');s.className='live-person';s.textContent=text;s.style.setProperty('--person',color||'#6b7280');return s;}
// A declaration (hoisted): render() can run before this line.
function escapeHtml(s){return String(s).replace(/[<>&"']/g,c=>'&#'+c.charCodeAt(0)+';');}
// A name tag on the map, as a marker (the map draws text only on markers); with `ring`, circled in the person's color.
const safeColor=c=>/^#[0-9a-f]{6}$/i.test(c||'')?c:'#6b7280';
// The same overlays for the 3D view (terrain-tools.js drawOverlay), by group: 'route' redrawn with the route,
// 'presence' with who is here, 'activity' with the chips. `var`: render() can run before this point.
var o3d;o3d??={route:{lines:[],markers:[]},presence:{lines:[],markers:[]}};
function line3D(group,pts,color,style='solid',width=5,opacity=.95,id){if(pts?.length>1)o3d[group].lines.push({coords:pts.map(p=>[p.lng,p.lat]),color,style,width,opacity,...(id?{id}:{})});}
function mark3D(group,at,make,z,key){if(at)o3d[group].markers.push({lng:at.lng,lat:at.lat,make,z,key:key&&JSON.stringify(key)});}
function nameTagElement(text,color,ring){const w=document.createElement('div');w.className='live-tag'+(ring?' ring':'');w.style.pointerEvents='none';w.innerHTML=`<span class="live-tag-in" style="--person:${safeColor(color)}">${ring?'<span class="live-ring"></span>':''}<span class="live-person">${escapeHtml(text)}</span></span>`;return w;}
function nameTag(at,text,color,ring=false,group='route'){mark3D(group,at,()=>nameTagElement(text,color,ring),4,['tag',text,color,ring]);return L.marker([at.lat,at.lng],{interactive:false,keyboard:false,icon:L.divIcon({className:'live-tag'+(ring?' ring':''),html:`<span class="live-tag-in" style="--person:${safeColor(color)}">${ring?'<span class="live-ring"></span>':''}<span class="live-person">${escapeHtml(text)}</span></span>`,iconSize:[0,0]})});}
function paintPresence(){
  const list=others();presenceLayer??=L.layerGroup().addTo(map);presenceLayer.clearLayers();(o3d??={route:{lines:[],markers:[]}}).presence={lines:[],markers:[]};
  if(!presenceLine){presenceLine=document.createElement('p');presenceLine.className='helper live-presence';presenceLine.setAttribute('aria-live','polite');$('route-name').insertAdjacentElement('afterend',presenceLine);}
  const label=o=>o.self?'your other device':o.name||personName(o.login),colorFor=o=>o.self?(doc.color||'#274e3c'):o.color||colorOf(o.login);
  const live=[...new Map(list.map(o=>[label(o),colorFor(o)]))];
  const drawn=authorRanges()?[...new Set(doc.routing.legs.map(l=>l.by).filter(Boolean))].map(by=>[by===myLogin?'you':personName(by),by===myLogin?(doc.color||'#274e3c'):colorOf(by)]):[];
  const shown=live.length?[['Editing live with',live]]:drawn.length>1?[['Drawn by',drawn]]:[];
  // On a route planned together, whether live editing is connected and whether your edits are saved yet.
  const together=doc.updatedAt&&(doc.grantId||list.length||routeShared?.get(doc.id)),down=together&&liveWanted()&&(!liveConn||liveConn.doc!==doc||liveConn.down);
  const status=down?'Reconnecting… your edits save when it is back.':doc.canSuggest?(editSeq===cleanSeq?'':sentSuggestion?.get(doc)===editSeq?`Suggestion sent · ${doc.sharedByName||doc.sharedBy} accepts or declines each part.`:'Not sent yet.'):together&&editSeq!==cleanSeq?'Not saved yet.':'';
  // The server refused these changes: they will not save by themselves, so the way back is always offered.
  const refused=status==='Not saved yet.'&&refusedSave?.get(doc)===editSeq;
  presenceLine.hidden=!shown.length&&!status;presenceLine.replaceChildren(...shown.flatMap(([lead,people])=>[lead+' ',...people.flatMap(([n,c],i)=>[...(i?[', ']:[]),chip(n,c)])]),
    ...(status?[Object.assign(document.createElement('span'),{className:'live-status',textContent:(shown.length?' · ':'')+(refused?'Not saved: your last change was not accepted.':status)})]:[]),
    ...(status==='Not saved yet.'&&(refused||!canSendLive(doc))?[' ',iconButton('↺','Revert: discard your unsaved changes and load the saved route (with everyone’s latest changes)',revertToSaved,'revert')]:[]),...suggestionSummary());
  if(suggestionSummary().length)presenceLine.hidden=false;
  for(const o of list)if(o.focus){const c=colorFor(o)||'#c2410c';
    nameTag(o.focus,label(o),c,true,'presence').addTo(presenceLayer);}
  tools?.setOverlay3D('presence',o3d.presence);
  paintLines();
}
// Everyone's own lines on the map, each in its author's color with a name tag at its start (solid: dashes mean
// off-trail here). While you are on your own line, the route itself shows faded in its authors' colors.
// A person by name (their chosen name, else the one the server knows): never their login; until the names arrive, the
// part before the @ (and the list is asked for, then the map redraws).
function personName(login){const m=memberInfo?.get(login);if(!m&&identityOk&&!memberNames)members();return m?.name||String(login||'').split('@')[0]||'Someone';}
// A line you drew any of (started, or attached to). Its label: whose it is, or whose it has become.
function myLine(l){return l.by===myLogin||l.routing.legs.some(g=>g.by===myLogin);}
function lineLabel(l){const who=[...new Set(l.routing.legs.length?l.routing.legs.map(g=>g.by||l.by):[l.by])];
  if(who.length>1)return 'Shared line: '+who.map(b=>b===myLogin?'you':personName(b)).join(' & ');
  return l.by===myLogin?'Your line':`${personName(l.by)}’s line`;}
function drawPlanningLines(editing){
  if(doc._editing&&doc._main?.points?.length>1){const legs=doc._main.routing?.legs,base=doc.color||'#274e3c';
    for(const pts of legs?.length?legs.map(l=>[l.points,(l.by&&l.by!==myLogin&&colorOf(l.by))||base]):[[doc._main.points,base]])
      {L.polyline(pts[0].map(p=>[p.lat,p.lng]),{color:pts[1],weight:6,opacity:.5,interactive:false}).addTo(drawings);line3D('route',pts[0],pts[1],'solid',6,.5);}}
  for(const line of doc.lines||[]){if(line.id===doc._editing||!line.routing.anchors.length)continue;
    // Stretch by stretch, each in its drawer's color (yours the route's own, with a white edge).
    const pts=flatten(line.routing),mine=myLine(line),tag=line.routing.legs.at(-1)?.by||line.by,c=colorOf(tag)||'#6b7280';
    const runs=[];for(const g of line.routing.legs){const by=g.by||line.by,last=runs.at(-1);if(last?.by===by)last.pts.push(...g.points.slice(1));else runs.push({by,pts:g.points.slice()});}
    for(const {by,pts:rp} of runs){const gc=colorOf(by)||'#6b7280',own=by===myLogin;
      if(own){L.polyline(rp.map(p=>[p.lat,p.lng]),{color:'#ffffff',weight:9,opacity:.95,interactive:false}).addTo(drawings);line3D('route',rp,'#ffffff','solid',9,.95,line.id);}
      L.polyline(rp.map(p=>[p.lat,p.lng]),{color:gc,weight:5,opacity:own?1:.85,interactive:false}).addTo(drawings);line3D('route',rp,gc,'solid',5,own?1:.85,line.id);}
    if(editing)line.routing.anchors.forEach((a,i)=>{
      const end=i===0||i===line.routing.anchors.length-1,ac=colorOf(line.routing.legs[Math.min(i,line.routing.legs.length-1)]?.by||line.by)||'#6b7280';
      L.circleMarker([a.lat,a.lng],{radius:end?6:3.5,color:'#ffffff',fillColor:ac,fillOpacity:1,weight:end?2:1.5,interactive:false}).addTo(drawings);
      mark3D('route',a,()=>{const dot=document.createElement('div');dot.className='line-dot'+(end?' end':'');dot.style.setProperty('--person',safeColor(ac));return dot;},3,['dot',line.id,i,ac,end]);
    });
    if(pts.length>1){
      // Its menu (a wide, invisible target, easy to hit with a finger). Yours (any line you drew a stretch of): a tap
      // works on it (while editing, only when clearly on it: map click), right-click / long-press for its menu. Someone
      // else's: right-click to remove it, for the route's owner while editing. Any other tap is the map's.
      const own=mine&&!doc.canSuggest,removable=!mine&&!doc.grantId&&!doc.canSuggest&&editing;
      if(own||removable){const hit=L.polyline(pts.map(p=>[p.lat,p.lng]),{weight:26,opacity:0,bubblingMouseEvents:!(own&&!editing),className:'line-hit'}).on('contextmenu',e=>lineMenu(line,e.latlng));
        if(own&&!editing)hit.on('click',e=>{const p={lat:e.latlng.lat,lng:e.latlng.lng};if(tools?.onMapClick(p))return;workOnLine(line);});hit.addTo(drawings);}}
    nameTag(pts.at(-1),lineLabel(line),c).addTo(drawings);}
}
// Planning together: the route is saved, and it is shared for editing (either way), someone else has it open, or it
// already has someone's own line. Own routes ask the server once whether they are shared for editing.
var linesBar=null,routeShared=new Map();
function planningTogether(){
  if(!routeShared||!identityOk||!myLogin||!doc.id||!doc.updatedAt)return false;
  if(!doc.grantId&&!routeShared.has(doc.id)){const id=doc.id;routeShared.set(id,false);
    api('grants').then(gs=>{routeShared.set(id,gs.some(g=>g.level==='edit'&&g.scope.kind==='routes'&&g.scope.id===id));if(doc.id===id)paintLines();},()=>routeShared.delete(id));}
  return !!(doc.grantId||others().length||doc.lines?.length||routeShared.get(doc.id));
}
// ---- The gap between people's pieces. Pieces: the route, and each person's own line. Between the two closest ends of two
// different pieces (yours first: your line to whatever is nearest it), the walking distance along trails (the snapping
// service), drawn dotted. Worked out again only when an end moves, a moment after the last change. ----
var gapState=null,gapTimer=null;
// A piece's points thinned to at most ~400 (enough to tell whether an end touches it anywhere).
const thin=pts=>{const k=Math.max(1,Math.ceil(pts.length/400));return pts.filter((_,i)=>i%k===0||i===pts.length-1);};
// The nearest point to p along a line (on its segments, not only at its points).
function nearestAlong(pts,p){if(pts.length===1)return {d:metres(pts[0],p),q:pts[0]};let best=null;const k=Math.cos(p.lat*Math.PI/180);
  for(let i=1;i<pts.length;i++){const a=pts[i-1],b=pts[i],dx=(b.lng-a.lng)*k,dy=b.lat-a.lat,l=dx*dx+dy*dy,t=l?Math.max(0,Math.min(1,((p.lng-a.lng)*k*dx+(p.lat-a.lat)*dy)/l)):0,q={lat:a.lat+dy*t,lng:a.lng+(b.lng-a.lng)*t},d=metres(p,q);if(!best||d<best.d)best={d,q};}
  return best;}
function gapPieces(){const c=canonical(doc),out=[];if(c.points?.length)out.push({label:'the route',pts:c.points,mine:false});
  for(const l of c.lines||[]){const pts=flatten(l.routing);if(pts.length)out.push({label:lineLabel(l).replace(/^Your/,'your'),pts,mine:myLine(l)});}return out;}
// The closest open gap: from an end of one piece to the nearest point of another (a line meeting the route anywhere along
// it, as a branch does, is joined there). Pairs already joined (under 20 m) are left out; yours count first.
function gapPair(){const pieces=gapPieces();if(pieces.length<2)return null;let best=null,joined=0,pairs=0;
  for(let i=0;i<pieces.length;i++)for(let j=i+1;j<pieces.length;j++){const a=pieces[i],b=pieces[j];pairs++;let pair=null;
    for(const [x,y] of [[a,b],[b,a]])for(const end of [x.pts[0],x.pts.at(-1)]){const n=nearestAlong(thin(y.pts),end);if(!pair||n.d<pair.d)pair={d:n.d,from:end,to:n.q,a:x.label,b:y.label};}
    if(pair.d<20){joined++;continue;}const score=pair.d*((a.mine||b.mine)?.5:1);if(!best||score<best.score)best={...pair,score};}
  return best||(joined===pairs?{joined:true}:null);}
// Worked out again a moment after an end moves; never redrawn during a drag or a calculation. Measured along trails only
// up to 5 km apart (further, the straight distance: a trail download that size should be someone's choice).
var gapAll=false;
function updateGap(){const pair=gapPair();gapAll=!!pair?.joined;if(!pair||pair.joined){gapState=null;return;}
  const key=[pair.from,pair.to].map(p=>p.lat.toFixed(6)+','+p.lng.toFixed(6)).join('|');if(gapState?.key===key)return;
  const far=pair.d>5000;gapState={key,a:pair.a,b:pair.b,metres:pair.d,points:[pair.from,pair.to],how:far?'far':'measuring'};
  clearTimeout(gapTimer);if(far)return;
  gapTimer=setTimeout(async()=>{const k=key;let next;
    try{const r=await snapLeg(pair.from,pair.to),pts=r.points.map(p=>({lat:p.lat,lng:p.lng})),lead=metres(pair.from,pts[0]),tail=metres(pts.at(-1),pair.to);
      // To the ends themselves: the bits between them and the trail are part of the gap (and said, when they are long).
      next={metres:(r.distance??distance(pts))+lead+tail,points:[pair.from,...pts,pair.to],how:lead+tail>100?'mostly':'trail'};}
    catch(e){next={how:e instanceof TypeError?'offline':'none'};}
    if(gapState?.key!==k)return;gapState={...gapState,...next};
    const redraw=()=>{if(gapState?.key!==k)return;if(pointDrag||routingBusy)return setTimeout(redraw,500);paintLines();render(false);};redraw();},800);}
function gapText(){const g=gapState;if(!g)return gapAll?'Joined: everyone’s pieces meet.':null;
  const how={trail:' on trail',mostly:' (mostly on trail)',measuring:' (measuring…)',far:' straight (too far apart to measure on trail)',offline:' straight (measuring on trail needs a connection)',none:' straight (no trail connects them)'}[g.how]||'';
  return `Gap: ${formatDistance(g.metres)}${how} between ${g.a} and ${g.b}.`;}
function drawGap(){const g=gapState;if(!g||g.points.length<2)return;
  L.polyline(g.points.map(p=>[p.lat,p.lng]),{color:'#6b7280',weight:4,dashArray:'1 7',lineCap:'round',opacity:.9,interactive:false}).addTo(drawings);line3D('route',g.points,'#6b7280','dotted',4,.9);}
function paintLines(){
  if(!presenceLine)return;
  // Below the chart, just above the waypoints: the route and its numbers come first (2026-12-01).
  if(!linesBar){linesBar=document.createElement('div');linesBar.className='lines-bar';$('editor').querySelector('.section-line').insertAdjacentElement('beforebegin',linesBar);}
  // Someone who may only suggest has no own lines: their changes are the suggestion itself.
  if(!planningTogether()||doc.canSuggest){linesBar.hidden=true;return;}
  // Usually one line each; two devices starting one at once can make two, and each stays reachable.
  const own=(doc.lines||[]).filter(myLine),on=own.some(l=>l.id===doc._editing),parts=[];
  const btn=(text,fn,cls='secondary')=>{const b=document.createElement('button');b.type='button';b.className=cls;b.textContent=text;b.disabled=routingBusy;b.onclick=fn;return b;};
  if(!own.length)parts.push(btn('Plan my own line',startLine));
  if(on)parts.push(btn('Back to the route',()=>switchLine(null)),btn('Join to route',joinMine,'secondary primary-line'),btn('Delete my line',deleteMine,'secondary danger'));
  if(own.length&&!on)parts.push(Object.assign(document.createElement('span'),{className:'helper',textContent:'Tap your line on the map to work on it.'}));
  // The route's owner can clear away anyone's line (changing it stays with its author).
  if(!doc.grantId)for(const l of doc.lines||[])if(l.by!==myLogin)parts.push(btn(`Remove ${lineLabel(l)}`,()=>removeLine(l)));
  if(on)parts.unshift(chip('Drawing your own line',doc.color||'#274e3c'));
  const gap=gapText();if(gap)parts.push(Object.assign(document.createElement('span'),{className:'gap-note',textContent:gap}));
  linesBar.hidden=false;linesBar.replaceChildren(...parts);
}
// ---- Suggested changes (route-merge.js proposalSections). Someone who may only suggest edits as usual; each finished edit
// is sent as their suggestion. The owner sees each changed stretch dashed in the suggester's color, with Accept (✓) and
// Decline (✕) on it, and the same for each suggested waypoint; accepting puts it in and saves. ----
var sentSuggestion=new WeakMap(),suggestions=null,acceptedFrom=new WeakMap();
function resumeSuggestion(item){const p=item.proposal;delete doc.proposal;if(!p?.routing||!p.base?.routing)return;
  doc.routing=structuredClone(p.routing);doc.checkpoints=structuredClone(p.checkpoints||[]);doc.points=routePath(doc.routing,!!doc.outAndBack);editSeq++;
  // Unchanged since it was sent: it stays sent.
  if(p.base.updatedAt===item.updatedAt){sentSuggestion.set(doc,editSeq);return;}
  // Made on an older version: opened on that version, so its next send merges it onto the route as it is now (a join
  // calculated like any merge), and is sent again.
  doc.updatedAt=p.base.updatedAt;setSyncBase(doc,{...structuredClone(item),routing:p.base.routing,checkpoints:p.base.checkpoints,points:routePath(p.base.routing,!!item.outAndBack),updatedAt:p.base.updatedAt});
  setTimeout(()=>liveSaveSoon(true),0);}
function fetchSuggestions(){const d=doc;if(!identityOk||!d.id||!d.updatedAt||d.grantId){if(suggestions){suggestions=null;render(false);}return;}
  api(`routes/${d.id}/proposals`).then(list=>{if(doc!==d)return;suggestions={id:d.id,list};render(false);},()=>{});}
// What is still to decide: each suggester's pending (or stale) sections and waypoints against the route as it is now.
var openMemo=null,dismissing=new Set();
function openSuggestions(){if(!suggestions||suggestions.id!==doc.id||doc.grantId)return [];
  if(openMemo&&openMemo.list===suggestions.list&&openMemo.doc===doc&&openMemo.seq===editSeq&&openMemo.clean===cleanSeq&&openMemo.writing===writes.has(doc.id)&&openMemo.routing===doc.routing)return openMemo.out;
  const cur=canonical(doc),now=cur.routing||routingOf(cur),out=[];
  for(const p of suggestions.list){if(!p.base?.routing||!p.routing)continue;const items=[];
    for(const sec of proposalSections(p.base.routing,p.routing)){if(p.declined.includes(sec.key))continue;const st=sectionStatus(p.base.routing,now,p.routing,sec);if(st.status!=='accepted')items.push({p,sec,...st});}
    for(const w of waypointSuggestions(p.base.checkpoints,p.checkpoints)){if(p.declined.includes(w.key))continue;const status=waypointStatus(cur.checkpoints,w);if(status!=='accepted')items.push({p,wp:w,status});}
    out.push({p,items});
    // Everything in it accepted or declined: it is done.
    // Only once that is saved (the save says whose suggestion it took, for the credit), never on unsaved local state.
    // Only this version of it: a newer suggestion they sent meanwhile (not listed here yet) stays.
    const k=doc.id+'\n'+p.author+'\n'+p.updated;if(!items.length&&editSeq===cleanSeq&&!writes.has(doc.id)&&!dismissing.has(k)){dismissing.add(k);api(`routes/${doc.id}/proposals/${encodeURIComponent(p.author)}?updated=${encodeURIComponent(p.updated)}`,'DELETE').catch(()=>dismissing.delete(k));}}
  openMemo={list:suggestions.list,doc,seq:editSeq,clean:cleanSeq,writing:writes.has(doc.id),routing:doc.routing,out};return out;}
const decline=async(p,keys)=>{try{suggestions={id:doc.id,list:await api(`routes/${doc.id}/proposals/${encodeURIComponent(p.author)}/decline`,'POST',{keys})};render(false);}catch(e){toast(e.message);}};
function acceptSuggestion(x){if(routingBusy)return toast('Wait for the current route calculation.');if(doc._editing)return toast('Go back to the route first, then accept.');
  // Only a change still pending is an edit (Accept all walks a list made before its first accept changed the route).
  if(x.wp){if(waypointStatus(doc.checkpoints,x.wp)!=='pending')return;remember();doc.checkpoints=applyWaypoint(doc.checkpoints,x.wp);}
  else{const now=doc.routing||routingOf(doc),st=sectionStatus(x.p.base.routing,now,x.p.routing,x.sec);if(st.status!=='pending')return;
    remember();doc.routing=applySection(now,x.p.routing,x.sec,st.at);doc.points=routePath(doc.routing,!!doc.outAndBack);delete doc.elevation;}
  acceptedFrom.set(doc,new Set([...(acceptedFrom.get(doc)||[]),x.p.author]));render();queueSave(false,{live:true}).catch(e=>toast(e.message));}
// Under the route name: "Alex suggested 3 changes", with accept-all and decline-all.
function suggestionSummary(){const open=openSuggestions().filter(o=>o.items.length);if(!open.length)return [];
  return open.flatMap(({p,items})=>{const who=p.authorName||p.author,pending=items.filter(i=>i.status==='pending');
    const box=document.createElement('span');box.className='suggest-summary';box.append(chip(`${who} suggested ${items.length} change${items.length>1?'s':''}`,p.color));
    if(pending.length)box.append(iconButton('✓',`Accept all of ${who}’s changes that still fit`,()=>{for(const x of pending)acceptSuggestion(x);}));
    box.append(iconButton('✕',`Decline all of ${who}’s changes`,()=>decline(p,items.map(i=>i.sec?.key||i.wp.key))));return [' ',box];});}
// Back to the saved version of the open route (after asking): your unsaved changes are discarded, and the route as it is
// on the server now (everyone's latest changes) is loaded.
async function revertToSaved(){const d=doc;if(!d.updatedAt||routingBusy)return;
  // Nothing goes out while you decide (a live save or a draft autosave would send what you are about to discard).
  clearTimeout(liveTimer);liveTimer=null;clearTimeout(autoTimer);autoTimer=null;
  if(!await ask({title:'Discard your unsaved changes?',message:'Your unsaved changes will be lost.',confirm:'Discard',danger:true})){if(doc===d)autosaveSoon();return;}
  if(doc!==d)return;await writes.get(d.id)?.catch(()=>{});
  // A save under way has finished; anything done since asking (a point, a drag) is not thrown away unasked.
  const seq=editSeq;if(doc!==d||!settled())return;if(editSeq===cleanSeq)return toast('Changes already saved.');
  let cur;try{cur=await api(livePath(d));}catch(e){return toast(e.message);}if(doc!==d||editSeq!==seq||!settled())return toast('Route changed. Revert cancelled.');
  const {proposal:_p,...saved}=cur;loadDoc(structuredClone(saved));setSyncBase(doc,structuredClone(saved));cleanSeq=autoSeq=editSeq;persist();render();if(doc.points.length>1)fit();}
function iconButton(icon,tip,fn,cls=''){const b=document.createElement('button');b.type='button';b.className='icon-action '+cls;b.textContent=icon;b.title=tip;b.setAttribute('aria-label',tip);b.onclick=e=>{e.stopPropagation();fn();};return b;}
// On the map: each suggested stretch dashed in the suggester's color, ✓ / ✕ at its middle; a stale one (you changed that
// stretch since) grey, with ✕ only. Suggested waypoints: a pin with ＋, ✎ or − and the same choices.
const halfway=pts=>{if(pts.length<2)return pts[0];const total=pts.reduce((n,p,i)=>i?n+metres(pts[i-1],p):0,0);let walked=0;
  for(let i=1;i<pts.length;i++){const d=metres(pts[i-1],pts[i]);if(walked+d>=total/2&&d){const t=(total/2-walked)/d;return {lat:pts[i-1].lat+(pts[i].lat-pts[i-1].lat)*t,lng:pts[i-1].lng+(pts[i].lng-pts[i-1].lng)*t};}walked+=d;}return pts.at(-1);};
function drawSuggestions(){for(const {p,items} of openSuggestions())for(const x of items){
  const who=p.authorName||p.author,c=x.status==='stale'?'#8a8f8c':p.color||'#5f3dc4';let at,what;
  if(x.sec){const [pf,pt]=x.sec.prop,pl=p.routing.anchors.length,legs=p.routing.legs.slice(Math.max(pf,0),Math.min(pt,pl-1));
    const pts=legs.length?legs.flatMap((l,i)=>i?l.points.slice(1):l.points):p.routing.anchors.slice(Math.max(pf,0),Math.min(pt,pl-1)+1);
    if(pts.length>1){L.polyline(pts.map(q=>[q.lat,q.lng]),{color:c,weight:6,dashArray:'10 8',opacity:.95,interactive:false}).addTo(drawings);line3D('route',pts,c,'dashed',6);}
    // Halfway along the stretch (never on its end, where a suggested waypoint often sits).
    at=halfway(pts);what='route change';}
  else{at=x.wp.to||x.wp.from;what={add:'new waypoint',change:'waypoint change',remove:'waypoint removal'}[x.wp.kind];}
  if(!at)continue;
  const tag=x.wp?{add:'＋',change:'✎',remove:'−'}[x.wp.kind]+' ':'',name=x.wp?(x.wp.to||x.wp.from).name:'';
  const card=()=>{const box=document.createElement('span');box.className='suggest-actions';box.style.setProperty('--person',c);
    box.append(Object.assign(document.createElement('span'),{className:'suggest-what',textContent:tag+(name||who),title:`${who}’s ${what}${x.status==='stale'?' (you changed this part since; it no longer fits)':''}`}));
    if(x.status==='pending')box.append(iconButton('✓',`Accept ${who}’s ${what}`,()=>acceptSuggestion(x),'accept'));
    box.append(iconButton('✕',`Decline ${who}’s ${what}`,()=>decline(p,[x.sec?.key||x.wp.key]),'decline'));return box;};
  mark3D('route',at,()=>{const w=document.createElement('div');w.className='suggest-mark';w.append(card());return w;},9,['suggest',doc.id,p.author,p.updated,p.declined.length,x.sec?.key||x.wp.key,x.status]);
  const m=L.marker([at.lat,at.lng],{keyboard:false,zIndexOffset:300,icon:L.divIcon({className:'suggest-mark',html:'',iconSize:[0,0]})}).addTo(drawings),el=m.getElement();if(!el)continue;
  el.append(card());}}
// A waypoint where you right-clicked (or long-pressed) the map, on the route that is open; the planner opens on it.
function addWaypointAt(p){if(routingBusy)return toast('Wait for the current route calculation.');
  remember();doc.checkpoints.push({id:waypointId(),lat:p.lat,lng:p.lng,name:`Waypoint ${doc.checkpoints.length+1}`});
  if(mode==='checkpoint')setMode('draw');else render();
  if(!planVisible())window.dispatchEvent(new CustomEvent('show-plan'));
  }
// A change to the lines: the undo history belongs to one line, so it starts afresh; with others here it saves at once.
function lineEdit(fn){if(routingBusy){toast('Wait for the current route calculation.');return false;}fn();history=[];future=[];editSeq++;persist();render();return true;}
function startLine(){
  if(lineEdit(()=>{const id='l'+crypto.randomUUID().replaceAll('-','').slice(0,20);unswap(doc);doc.lines=[...(doc.lines||[]),{id,by:myLogin,routing:{anchors:[],legs:[]}}];swapIn(doc,id);}))
    toast('Tap the map to draw your line');
}
// A planning line's menu: yours to work on, join or delete; someone else's for the route's owner to remove.
function lineMenu(line,at,show){if(!line||doc.canSuggest)return false;const items=[],busy=()=>{toast('Wait for the current route calculation.');return true;};
  // From the overview (planner closed), Join and Delete open the planner first: changes happen where you can see them.
  const inPlanner=fn=>()=>{if(!planVisible())window.dispatchEvent(new CustomEvent('show-plan'));fn();};
  if(myLine(line)){
    items.push(['Join to route',true,inPlanner(async()=>{if(doc._editing!==line.id)switchLine(line.id);if(doc._editing===line.id)await joinMine();})]);
    items.push(['Delete my line',false,inPlanner(()=>removeLine(line))]);}
  else if(!doc.grantId)items.push([`Remove ${lineLabel(line)}`,false,()=>removeLine(line)]);
  if(!items.length)return false;if(routingBusy)return busy();
  menu({lat:at.lat,lng:at.lng},items,show);return true;}
// Your own line (not the one you are on) under a tap: within 14 px of it, and nearer to it than to the line being drawn.
function ownLineAt(ll){const at=map.latLngToContainerPoint(ll),px=pts=>{let best=Infinity;for(let i=1;i<pts.length;i++){const a=map.latLngToContainerPoint([pts[i-1].lat,pts[i-1].lng]),b=map.latLngToContainerPoint([pts[i].lat,pts[i].lng]),dx=b.x-a.x,dy=b.y-a.y,l=dx*dx+dy*dy,t=l?Math.max(0,Math.min(1,((at.x-a.x)*dx+(at.y-a.y)*dy)/l)):0;best=Math.min(best,Math.hypot(at.x-a.x-t*dx,at.y-a.y-t*dy));}return best;};
  if(doc.canSuggest)return null;const here=doc.points.length>1?px(doc.points):Infinity;let pick=null,d=14;
  for(const l of doc.lines||[])if(myLine(l)&&l.id!==doc._editing){const v=px(flatten(l.routing));if(v<d&&v<here){d=v;pick=l;}}return pick;}
// On a shared line: a stretch someone else drew that a change would move or take away (null when none).
// The points of lines someone else has only started (no stretch yet, as last saved): they stay exactly where put.
const pointKey=p=>p.lat+','+p.lng;
function startedPoints(){return (baseOf.get(doc)?.lines||[]).filter(l=>!l.routing.legs.length&&l.by&&l.by!==myLogin).flatMap(l=>l.routing.anchors.map(p=>({at:pointKey(p),by:l.by})));}
function heldStarts(candidate){const held=new Set(startedPoints().map(h=>h.at)),out=new Set();candidate.anchors.forEach((p,i)=>{if(held.has(pointKey(p)))out.add(i);});return out;}
// On the route (not a line), for anyone but its owner: stretches joined in from someone else's line are theirs.
const joinedOnly=r=>({...r,legs:(r?.legs||[]).map(g=>g.joined?g:{...g,by:undefined})});
function lockedStretch(candidate){if(!doc._editing)return doc.grantId?heldStretch(joinedOnly(doc.routing),candidate,myLogin):null;
  const by=heldStretch(doc.routing,candidate,myLogin);if(by)return by;
  const had=new Set((doc.routing?.anchors||[]).map(pointKey)),now=new Set(candidate.anchors.map(pointKey));
  return startedPoints().find(h=>had.has(h.at)&&!now.has(h.at))?.by||null;}
// ---- Permits: what the route likely needs (server: lib/permits.mjs; the route stays on your server), as it is planned.
// Day or overnight changes the answer: the route's own choice, or a guess from its length (over 24 km round trip).
var permitState=null,permitTimer=null,permitOpen=false,shownPermits=null;
// The permit entry point the card names (suggested or chosen), as a trailhead post on the flat map and in 3D: a tap
// opens its Recreation.gov details.
const POST_SVG='<svg viewBox="0 0 28 34" width="28" height="34" aria-hidden="true"><path d="M6 3h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" fill="#173e36" stroke="#fff" stroke-width="1.5"/><path d="M9 8h10M9 11.5h7" stroke="#f4f1ea" stroke-width="1.6" stroke-linecap="round"/><path d="M14 16v15" stroke="#173e36" stroke-width="3" stroke-linecap="round"/><path d="M14 16v15" stroke="#fff" stroke-width="1" stroke-linecap="round" opacity=".55"/><ellipse cx="14" cy="32" rx="4" ry="1.3" fill="#0004"/></svg>';
let entryLayer=null,entryShown='';
function paintEntryPost(entry){
  const ok=entry&&Number.isFinite(entry.lat)&&Number.isFinite(entry.lng),key=ok?[entry.id,entry.lat,entry.lng].join():'';
  if(key===entryShown)return;entryShown=key;
  entryLayer??=L.layerGroup().addTo(map);entryLayer.clearLayers();
  const label=ok?(entry.name||'Permit entry point')+(entry.code?' ('+entry.code+')':''):'';
  if(ok)L.marker([entry.lat,entry.lng],{keyboard:true,zIndexOffset:250,title:label+'. Press Enter for details.',
    icon:L.divIcon({className:'entry-post',html:POST_SVG,iconSize:[28,34],iconAnchor:[14,32]})})
    .bindTooltip(label,{direction:'top',offset:[0,-30]}).bindPopup(()=>recgovCard(entry,{api})).addTo(entryLayer);
  tools?.setOverlay3D('entry',ok?{lines:[],markers:[{lng:entry.lng,lat:entry.lat,z:5,key:JSON.stringify(['entry',key]),make:()=>{
    const b=document.createElement('button');b.type='button';b.className='entry-post entry-post-3d';b.innerHTML=POST_SVG;b.title=label;b.setAttribute('aria-label',label+', details');
    // The card fades out on a tap anywhere else, Escape, or when focus leaves it; a second tap on the post closes it too.
    const close=card=>{if(!card||card.classList.contains('closing'))return;card.classList.add('closing');document.removeEventListener('pointerdown',card._away,true);document.removeEventListener('keydown',card._esc,true);
      setTimeout(()=>card.remove(),180);};
    b.onclick=e=>{e.stopPropagation();const open=b.querySelector('.entry-post-card');if(open){close(open);return;}
      const card=document.createElement('div');card.className='entry-post-card';card.tabIndex=-1;card.append(recgovCard(entry,{api}));card.onclick=e=>e.stopPropagation();b.append(card);
      card._away=ev=>{if(!b.contains(ev.target))close(card);};card._esc=ev=>{if(ev.key==='Escape')close(card);};
      document.addEventListener('pointerdown',card._away,true);document.addEventListener('keydown',card._esc,true);
      b.addEventListener('focusout',ev=>{if(!b.contains(ev.relatedTarget)&&ev.relatedTarget)close(card);});};
    return b;}}]}:null);
}
function paintPermits(){const box=$('permits');if(!box)return;const c=canonical(doc);
  if(c.points.length<2){box.hidden=true;permitState=null;paintEntryPost(null);return;}
  const trip=tripOf(doc,distance(c.points)),query=permitQuery(doc,permitPoints(c.points,c.outAndBack),trip),key=JSON.stringify(query);
  if(permitState?.key!==key||permitState.d!==doc){const d=doc,pending={d,key,loading:true};permitState=pending;clearTimeout(permitTimer);
    permitTimer=setTimeout(async()=>{try{const r=await api('permit-check','POST',query);
        if(permitState!==pending)return;permitState={d,key,...r};}
      catch{if(permitState!==pending)return;permitState={d,key,failed:true};}
      if(d===doc)paintPermits();},900);}
  // While a changed route or entry date is re-checked, the last answer for this route stays on screen: a blank
  // "Checking…" card pulled the panel's later sections up under the reader and left the card out of view.
  if(!permitState.loading)shownPermits=permitState;
  const st=permitState.loading&&shownPermits?.d===doc?shownPermits:permitState,editable=!doc.canSuggest&&!doc._editing&&(!doc.sharedBy||doc.canEdit),shown=[st,units(),trip,editable,!!doc.trip,doc.id,doc.updatedAt,doc.grantId,doc.entryDate,doc.permitEntry];
  if(!box.hidden&&box._shown&&box._shown.every((v,i)=>v===shown[i]))return;box._shown=shown;
  const saved=savedCopy(),watchSaved=saved?.updatedAt===doc.updatedAt&&saved&&key===JSON.stringify(permitQuery(saved,permitPoints(saved.points,saved.outAndBack),tripOf(saved,distance(saved.points))));
  const acc=permitsAccordion(st,{formatLength,route:doc,trip,api,watchSaved,open:permitOpen,onChange:editable?(field,v)=>{
    if(st.d!==doc||doc[field]===v||doc._editing||doc.canSuggest||doc.sharedBy&&!doc.canEdit)return;remember();if(v)doc[field]=v;else delete doc[field];render();}:null});
  acc.addEventListener('toggle',()=>{permitOpen=acc.open;});
  box.replaceChildren(acc);box.hidden=false;paintEntryPost(st.entry);}
// On the route, a tap on the end of someone's line binds the route's next point exactly to it (held there while the
// route is calculated), so the two meet; the point is an ordinary route point (tap it to remove it).
async function bindRouteTo(line,q){const ok=await addAnchor(q,undefined,{pinEnd:true,guided:false});
  if(ok===true)toast(`Bound to ${lineLabel(line).replace(/^Shared line: /,'the shared line of ').replace(/^Your/,'your')}. Tap the point to remove it.`);}
// While working on your line, a tap on an end point of someone else's line attaches yours to it there: one shared line
// (theirs keeps its stretches as they are; the gap between is snapped to the trail, or asked about with none).
function lineEndAt(ll){const at=map.latLngToContainerPoint(ll);let pick=null,d=18;
  for(const l of doc.lines||[]){if(l.id===doc._editing||!l.routing.anchors.length)continue;
    for(const [end,which] of [[l.routing.anchors[0],'start'],[l.routing.anchors.at(-1),'end']]){const q=map.latLngToContainerPoint([end.lat,end.lng]),v=Math.hypot(q.x-at.x,q.y-at.y);if(v<d){d=v;pick={line:l,end:which};}}}
  return pick;}
async function attachTo({line,end}){const id=doc._editing,mineNow=structuredClone(doc.routing||{anchors:[],legs:[]});if(!id||routingBusy)return;
  if(!mineNow.anchors.length)return toast('Draw your line first, then tap the end of the line to attach to.');
  if(!await ask({title:`Attach to ${lineLabel(line).replace(/^Shared line: /,'the shared line of ')}?`,message:'Your line joins theirs as one shared line.',confirm:'Attach'}))return;
  const key=r=>JSON.stringify(r),theirs0=key(line.routing),mine0=key(doc.routing||{anchors:[],legs:[]});
  const same=()=>doc._editing===id&&key(doc.routing||{anchors:[],legs:[]})===mine0&&key((doc.lines||[]).find(l=>l.id===line.id)?.routing)===theirs0;
  if(!same())return toast('The lines changed meanwhile. Tap the end again.');
  const theirs=structuredClone(line.routing),j=joinLine(theirs,mineNow,end);
  if(j.resnap.length){let off=false;routingBusy=true;render(false);const k=j.resnap[0];
    try{await calculate(j.routing,j.resnap,snapLeg,null,{pinned:new Set([k,k+1]),onOffTrail:o=>{if(o.none||o.unmapped)off=true;}});}catch(e){toast(e.message);return;}
    finally{routingBusy=false;render(false);}
    if(!same())return toast('The lines changed meanwhile. Tap the end again.');
    if(off&&!await ask({title:'No trail joins them',message:'No trail between the lines. Join with a straight section?',confirm:'Join straight'}))return;}
  if(!same())return toast('The lines changed meanwhile. Tap the end again.');
  // The joining stretch is yours (the server records it); every other stretch keeps its drawer, whichever way it now runs.
  const known=new Set([...theirs.legs,...mineNow.legs].map(stretchKey));for(const g of j.routing.legs)if(!known.has(stretchKey(g)))g.by=myLogin;
  if(!lineEdit(()=>{unswap(doc);doc.lines=(doc.lines||[]).filter(l=>l.id!==id).map(l=>l.id===line.id?{...l,routing:j.routing}:l);swapIn(doc,line.id);}))return;
  toast(`Attached to ${lineLabel(line).replace(/^Shared line: /,'the shared line of ')}. Keep going from either end; their stretches stay theirs.`);}
// Working on your line: the planner shows it, ready to draw (Back to the route returns).
function workOnLine(line){if(routingBusy)return toast('Wait for the current route calculation.');if(doc._editing!==line.id)switchLine(line.id);if(!planVisible())window.dispatchEvent(new CustomEvent('show-plan'));}
window.addEventListener('line-menu-3d',e=>{const d=e.detail||{},line=(doc.lines||[]).find(l=>l.id===d.id);
  if(d.tap&&line&&myLine(line)&&!doc.canSuggest){workOnLine(line);d.handled=true;return;}d.handled=lineMenu(line,d.at,d.show)===true;});
// Opening or closing the planner changes what a tap on a line does: redrawn when it does.
var planWas=null;window.addEventListener('sheetstate',()=>{const v=planVisible();if(planWas!==null&&v!==planWas)render(false);planWas=v;});
function switchLine(id){if(routingBusy)return;unswap(doc);if(id)swapIn(doc,id);history=[];future=[];persist();render();if(doc.points.length>1)fit();}
async function deleteMine(){const id=doc._editing,held=doc.grantId&&(doc.routing?.legs||[]).find(g=>g.by&&g.by!==myLogin);
  if(held)return toast(`This line has stretches ${personName(held.by)} drew; only they, or the route’s owner, can take those away.`);if(!id||!await ask({title:'Delete your line?',message:'It is removed from this route for everyone. The route itself is unchanged.',confirm:'Delete'}))return;
  if(doc._editing===id)lineEdit(()=>{unswap(doc);doc.lines=(doc.lines||[]).filter(l=>l.id!==id);if(!doc.lines.length)delete doc.lines;});}
async function removeLine(line){if(routingBusy)return toast('Wait for the current route calculation.');
  const others=[...new Set(line.routing.legs.map(g=>g.by||line.by).filter(b=>b!==myLogin))];
  if(others.length&&doc.grantId)return toast(`This line has stretches ${others.map(personName).join(' & ')} drew; only they, or the route’s owner, can take those away.`);const d=doc,mine=line.by===myLogin;if(!await ask({title:mine?'Delete your line?':`Remove ${lineLabel(line)}?`,message:'It is removed from this route for everyone. The route itself is unchanged.',confirm:mine?'Delete':'Remove'}))return;if(doc!==d||!(doc.lines||[]).some(l=>l.id===line.id))return;
  lineEdit(()=>{const on=unswap(doc);doc.lines=(doc.lines||[]).filter(l=>l.id!==line.id);if(!doc.lines.length)delete doc.lines;if(on&&on!==line.id)swapIn(doc,on);});}
// Join your line onto the route's nearest end (route-merge.js joinLine). The gap between them follows the trail; with
// no trail to follow you are asked before it is joined straight (dashed), never silently.
async function joinMine(){
  const id=doc._editing,main0=doc._main;if(!id||routingBusy)return;const line=structuredClone(doc.routing);
  // Someone else's save may replace the route while the gap is calculated or you are asked: never join onto the old one.
  const moved=()=>doc._editing!==id||doc._main!==main0;
  if(!line?.anchors.length)return toast('Draw your line first: tap the map.');
  const j=joinLine(doc._main?.routing||routingOf({points:doc._main?.points||[]}),line);
  if(j.resnap.length){let off=false;routingBusy=true;render(false);
    const k=j.resnap[0];try{await calculate(j.routing,j.resnap,snapLeg,null,{pinned:new Set([k,k+1]),onOffTrail:o=>{if(o.none||o.unmapped)off=true;}});}catch(e){toast(e.message);return;}
    finally{routingBusy=false;render(false);}
    if(moved())return toast('The route changed meanwhile. Tap Join to route again.');
    if(off&&!await ask({title:'No trail joins them',message:'No trail to the route. Join with a straight section?',confirm:'Join straight'}))return;}
  if(moved())return toast('The route changed meanwhile. Tap Join to route again.');
  if(!lineEdit(()=>{unswap(doc);markNewLegs(doc.routing,j.routing);doc.routing=j.routing;doc.points=flatten(j.routing);delete doc.elevation;
    doc.lines=(doc.lines||[]).filter(l=>l.id!==id);if(!doc.lines.length)delete doc.lines;}))return;
  toast(others().length?'Your line is now part of the route.':'Your line is now part of the route. Tap Save to keep it.');
}
// Settings › Your color: the palette, the current one marked, each with a name (lib/people.mjs PALETTE).
const COLOR_NAMES={'#d9480f':'Red-orange','#1971c2':'Blue','#9c36b5':'Purple','#c2255c':'Raspberry','#2b8a3e':'Green','#e67700':'Amber','#0c8599':'Teal','#5f3dc4':'Indigo'};
// Only the chosen color shows; a tap opens the palette beside it (a tap outside or Escape closes it).
const colorName=c=>COLOR_NAMES[c]||`Color ${palette.indexOf(c)+1}`;
function paintColorChoice(){const box=$('my-color');if(!box||!palette.length)return;
  const current=document.createElement('button');current.type='button';current.className='color-swatch';current.style.setProperty('--person',myColor||palette[0]);
  current.setAttribute('aria-haspopup','true');current.setAttribute('aria-expanded','false');current.setAttribute('aria-label',`Your color: ${colorName(myColor)}. Change`);
  const pop=document.createElement('div');pop.className='color-pop color-swatches';pop.setAttribute('role','radiogroup');pop.setAttribute('aria-label','Your color');pop.hidden=true;
  const close=()=>{pop.hidden=true;current.setAttribute('aria-expanded','false');document.removeEventListener('pointerdown',away,true);document.removeEventListener('keydown',esc,true);};
  const away=e=>{if(!box.contains(e.target))close();},esc=e=>{if(e.key==='Escape'){e.stopPropagation();close();current.focus();}};
  current.onclick=()=>{if(!pop.hidden)return close();pop.hidden=false;current.setAttribute('aria-expanded','true');document.addEventListener('pointerdown',away,true);document.addEventListener('keydown',esc,true);pop.querySelector('[aria-checked="true"]')?.focus();};
  pop.replaceChildren(...palette.map(c=>{const b=document.createElement('button');b.type='button';b.className='color-swatch';b.style.setProperty('--person',c);b.setAttribute('role','radio');b.setAttribute('aria-checked',String(c===myColor));b.setAttribute('aria-label',colorName(c));b.title=colorName(c);
    b.onclick=async()=>{close();if(c===myColor)return;try{myColor=(await api('me','PUT',{color:c})).color;paintColorChoice();render(false);}catch(e){toast(e.message);}};return b;}));
  box.replaceChildren(current,pop);}
$('save').onclick=async()=>{if(!paintSave(true))return;clearTimeout(autoTimer);autoTimer=null;
  try{await queueSave(false);}catch(e){toast(e.message);}};
async function openItem(item,activity,{fit:fitNow=true}={}){if(activity){viewedActivity=item;fadeOverview();tools?.setViewed3D(viewed3D(item));updateCursor();map.removeLayer(drawings);track.clearLayers();const viewedLines=drawnSegments(item).map(s=>s.map(p=>[p.lat,p.lng]));const viewedLine=L.polyline(viewedLines,{color:'#c06942',weight:4,interactive:false}).addTo(track);for(const l of assumedLines(item))L.polyline(l.map(p=>[p.lat,p.lng]),{color:'#ffffff',weight:2.5,dashArray:'1 8',interactive:false}).addTo(track);crossingsOfSegments(trackSegments(item.points,item.pauses)).then(c=>{if(viewedActivity!==item)return;const paths=underPaths(c),decks=deckPaths(c);if(!paths.length)return;const fixed=throughPassages(viewedLines,c);viewedLine.setLatLngs(fixed);drawUnder(track,paths,decks);tools?.setViewed3D({...viewed3D(item),lines:fixed.map(l=>l.map(([lat,lng])=>[lng,lat])),under:paths.map(p=>p.map(([lat,lng])=>[lng,lat])),decks:decks.map(p=>p.map(([lat,lng])=>[lng,lat]))});});syncHits();fit(item.points);panel(false);return true;}
  // The same saved version already open keeps its local edits; a different route (or a newer save of this one) replaces it after asking.
  if(doc.grantId&&item.grantId===doc.grantId)syncEditorRole(doc,item);
  if(item!==doc&&(!sameRoute(doc,item)||doc.updatedAt!==item.updatedAt)){if(!await confirmReplace(`Open “${item.name}”?`,'Open'))return false;loadDoc(structuredClone(item));if(item.updatedAt){setSyncBase(doc,structuredClone(item));if(!item.draft)cleanSeq=editSeq;}if(item.proposal)resumeSuggestion(item);}
  // Edit means the route itself: off your own line, if that is where you were.
  if(doc._editing&&!routingBusy){unswap(doc);history=[];future=[];persist();}
  switchTab('plan');if(fitNow)fit();return true;}
async function deleteItem(item,activity,{asked=false}={}){
  const draft=!activity&&(item.draft||!item.updatedAt);
  if(!asked&&!await askDelete(item.name,draft?(item.updatedAt?'The automatically saved draft is removed from your server.':'The draft and any pending save are removed.'):undefined))return false;
  const id=item.id,pending=!activity&&writes.get(id);if(!activity&&id){removing.add(id);paintShare();paintSave();}
  try{// A first autosave may already have sent its unversioned create. Delete after it settles.
    if(pending)await pending.catch(()=>{});
    if(activity||item.updatedAt||pending||routes.some(r=>r.id===id))await api((activity?'activities':'routes')+'/'+id,'DELETE');
    if(!activity){forgetCopy(id);routes=routes.filter(r=>r.id!==id);
      if(doc===item||id&&doc.id===id){clearTimeout(autoTimer);autoTimer=null;loadDoc({name:'Untitled adventure',points:[],checkpoints:[]});render();}}
    renderLibrary();if(activity||item.updatedAt||pending)await refresh();return true;
  }catch(e){toast(e.message);return false;}finally{if(!activity){removing.delete(id);paintShare();paintSave();}}}
// Closing the editor on a draft with nothing left in it (no points to clear): it was most likely meant to go, so ask
// (2026-12-02). Keep leaves it as it is. Not for a shared route, someone's own line, or one never saved.
async function closeEmptyDraft(){
  const d=doc;if(d.grantId||d._editing||d.points.length||d.checkpoints.length||!d.id||!(d.draft||!d.updatedAt))return false;
  if(!await ask({title:'Discard this draft?',confirm:'Discard',cancel:'Keep',danger:true}))return false;
  return deleteItem(d,false,{asked:true});
}
// Freshly recorded hikes (started in the last 3 days, not yet opened from My Content) wear a "New" chip, and the My
// Content folder in the dock shows how many. The first visit counts every hike already there as seen.
let activitiesLoaded=false;const SEEN_KEY='route-crafter-seen-hikes',FRESH_MS=3*864e5;
let seenHikes=(()=>{try{const v=JSON.parse(localStorage.getItem(SEEN_KEY));return Array.isArray(v)?new Set(v):null;}catch{return null;}})();
const isFresh=a=>!!seenHikes&&!seenHikes.has(a.id)&&Date.now()-Date.parse(a.startedAt||a.updatedAt||0)<FRESH_MS;
function saveSeen(){const recent=new Set(activities.filter(a=>Date.now()-Date.parse(a.startedAt||a.updatedAt||0)<FRESH_MS).map(a=>a.id));
  try{localStorage.setItem(SEEN_KEY,JSON.stringify([...seenHikes].filter(id=>recent.has(id))));}catch{}}
function markSeen(id){if(!seenHikes||seenHikes.has(id))return;seenHikes.add(id);saveSeen();renderLibrary();}
function freshBadge(){
  if(!seenHikes&&activitiesLoaded){seenHikes=new Set(activities.map(a=>a.id));saveSeen();}
  const n=activities.filter(isFresh).length,tab=document.querySelector('button[data-tab="routes"]');
  $('track-count').classList.toggle('fresh',n>0);
  if(tab){let chip=tab.querySelector('.fresh-chip');if(!n){chip?.remove();tab.removeAttribute('aria-description');}
    else{if(!chip){chip=document.createElement('span');chip.className='fresh-chip';chip.setAttribute('aria-hidden','true');tab.append(chip);}chip.textContent=String(n);tab.setAttribute('aria-description',`${n} new hike${n===1?'':'s'}`);}}}
function makeCard(item,activity){const el=document.createElement('button');el.className='list-row';el.dataset.id=item.id||'';el.dataset.updatedAt=item.updatedAt||'';if(!activity&&(item.draft||!item.updatedAt))el.dataset.draft='1';el.dataset.folder=item.folder||'';el.dataset.search=`${item.name} ${item.notes||''}`.toLowerCase();
  const swatch=document.createElement('span');swatch.className='row-swatch'+(activity?' track':'');swatch.style.setProperty('--swatch',activity?'#c06942':item.color||'#274e3c');swatch.setAttribute('aria-hidden','true');
  const text=document.createElement('span');text.className='row-text';const title=document.createElement('b');title.textContent=item.name;const meta=document.createElement('small');
  meta.textContent=[Number.isFinite(item.distance)?formatDistance(item.distance):'',activity?listDate(item.name,item.startedAt):waypointCount(item.checkpoints),item.folder||'',activity?{healthkit:'Apple Health',ios:'iPhone',browser:'Browser',import:'GPX import'}[item.source]||'':''].filter(Boolean).join(' · ');
  // A draft wears a grey pill so it stands out in the list.
  if(!activity&&item.draft){const pill=document.createElement('span');pill.className='draft-pill';pill.textContent='Draft';meta.prepend(pill,' ');}
  // Suggestions waiting (a blue chip with how many) and shared with people (the people icon, who on hover).
  const waiting=!activity&&routeActivity.get(item.id),sharedWith=!activity&&routeSharing.get(item.id),badges=document.createElement('span');badges.className='row-badges';
  if(activity&&isFresh(item)){const chip=document.createElement('span');chip.className='new-chip';chip.textContent='New';badges.append(chip);}
  if(waiting){const chip=document.createElement('span');chip.className='activity-chip';chip.style.setProperty('--person',safeColor(waiting.people[0]?.color));chip.textContent=String(waiting.count);chip.title=activityText(waiting);chip.setAttribute('aria-label',chip.title);badges.append(chip);}
  if(sharedWith?.length){const icon=document.createElement('span');icon.className='shared-icon';icon.innerHTML=PEOPLE_ICON;icon.title=`Shared with ${sharedWith.join(', ')}`;icon.setAttribute('role','img');icon.setAttribute('aria-label',icon.title);badges.append(icon);}
  text.append(title,meta);const more=document.createElement('span');more.className='row-more';more.textContent='›';more.setAttribute('aria-hidden','true');
  el.append(swatch,text,...(badges.childNodes.length?[badges]:[]),more);el.setAttribute('aria-label',`${item.name}, ${meta.textContent}${waiting?', '+activityText(waiting):''}${sharedWith?.length?', shared with '+sharedWith.join(', '):''}${activity&&isFresh(item)?', new':''}`);
  el.onclick=()=>{if(activity)markSeen(item.id);window.dispatchEvent(new CustomEvent('open-detail',{detail:{item,activity}}));};return el;}
// Hikes are large (every GPS point), so the browser keeps copies and downloads only new or changed ones: the server's
// index lists each hike's id and version. With many missing (first visit, cleared storage) one full list is quicker.
async function syncActivities(){
  const index=await api('activities?index=1');
  syncPace(index);
  const cache=await tools?.getOffline('activity-sync').catch(()=>null),have=new Map((cache?.items||[]).map(a=>[a.id,a])),versions=cache?.metricsEpoch===2?{...cache.versions}:{};
  const missing=index.filter(x=>!have.has(x.id)||versions[x.id]!==x.updatedAt);
  // A version is recorded only once its hike has downloaded, so a failed download is retried next time.
  if(missing.length>20){const all=await api('activities');have.clear();for(const a of all){have.set(a.id,a);versions[a.id]=index.find(x=>x.id===a.id)?.updatedAt;}}
  else for(let i=0;i<missing.length;i+=4)await Promise.all(missing.slice(i,i+4).map(x=>api('activities/'+x.id).then(a=>{have.set(a.id,a);versions[a.id]=x.updatedAt;},e=>{if(e.status!==404)throw e;have.delete(x.id);})));
  const items=index.map(x=>have.get(x.id)).filter(Boolean);
  // Rewrite the saved copies only when the list changed: they hold every GPS point of every hike.
  const changed=cache?.metricsEpoch!==2||missing.length||items.length!==cache?.items?.length;
  return {items,metricsEpoch:2,versions:changed?Object.fromEntries(items.map(a=>[a.id,versions[a.id]])):null};}
let libraryAt=0,libraryRevision=0,libraryRun=null;
function refresh({ifStale=false,retry=true}={}){const revision=libraryRevision;
  if(ifStale&&Date.now()-libraryAt<30000)return Promise.resolve();
  if(libraryRun?.revision===revision)return libraryRun.promise;
  const promise=refreshNow(revision,retry).finally(()=>{if(libraryRun?.promise===promise)libraryRun=null;});libraryRun={revision,promise};return promise;}
async function refreshNow(revision,retry){try{const [saved,sync]=await Promise.all([api('routes'),syncActivities()]);if(revision!==libraryRevision)return retry?refresh({retry:false}):undefined;
    routes=saved;libraryLoaded=true;activities=sync.items;activitiesLoaded=true;libraryAt=Date.now();refreshSharedRoutes();refreshActivity();
    // Queue these transactions in the same order as the accepted library updates.
    if(sync.versions)tools?.saveOffline('activity-sync',sync).catch(()=>{});tools?.saveOffline('routes',routes).catch(()=>{});}
  catch(e){if(!(e instanceof TypeError)||!tools)throw e;return restoreLibrary(e,revision,retry);}renderLibrary();drawHistory();}
async function restoreLibrary(e,revision,retry){const saved=await tools.getOffline('routes'),recorded=(await tools.getOffline('activity-sync').catch(()=>null))?.items||await tools.getOffline('activities');if(revision!==libraryRevision)return retry?refresh({retry:false}):undefined;if(!saved&&!recorded)throw e;routes=saved||[];libraryLoaded=!!saved||libraryLoaded;activities=recorded||[];toast('Offline library. Reconnect to sync.');renderLibrary();drawHistory();}
function renderLibrary(){
  const listed=[...conflictCopies.filter(c=>!routes.some(r=>r.id===c.id)),...routes];
  $('route-count').textContent=listed.length;$('track-count').textContent=activities.length;
  for(const [prefix,items,activity] of [['library',listed,false],['activity',activities,true]]){
    const target=$(prefix+'-items'),folder=$(prefix+'-folder'),search=$(prefix+'-search'),sort=$(prefix+'-sort');
    const folders=[...new Set(items.map(i=>i.folder).filter(Boolean))].sort((a,b)=>a.localeCompare(b));
    const previous=folder.value;
    folder.replaceChildren(new Option('All folders',''),...folders.map(name=>new Option(name,name)));
    folder.value=folders.includes(previous)?previous:'';
    folder.hidden=!folders.length;
    $(prefix+'-filters').hidden=!items.length;
    function draw(){
      const shown=contentList(items,{folder:folder.value,search:search.value,sort:sort.value,activity});
      target.replaceChildren(...shown.map(item=>makeCard(item,activity)));
      if(!shown.length){
        const empty=document.createElement('p');empty.className='helper';
        empty.textContent=items.length?'No matches':activity?'No hikes yet. Record a hike from Record or the iPhone app.':say('No routes yet. Tap Create route on the map to plan one.');
        target.append(empty);
      }
    }
    draw();
    search.oninput=folder.onchange=sort.onchange=()=>{draw();window.dispatchEvent(new Event('content-filtered'));};
  }
  freshBadge();window.dispatchEvent(new CustomEvent('librarychange'));
}
// ---- Which maps the Map layers menu offers ----
// Built-in maps are all on by default; Settings → Maps turns them off or adds the person's own tile sources.
// Kept in this browser: { hidden: [ids], custom: [{id, name, url, attribution}] }.
const BUILT_IN_MAPS=[['topo','Topo'],['terrain','Terrain'],['satellite','Aerial (NAIP/Esri)'],['hybrid','Hybrid'],['mapbox','Satellite'],['street','Street']];
const mapPrefs=(()=>{let p={};try{p=JSON.parse(localStorage.getItem('map-prefs'))||{};}catch{}
  p={hidden:Array.isArray(p.hidden)?p.hidden:[],custom:Array.isArray(p.custom)?p.custom:[]};
  // The old Settings → Transit basemap becomes the first custom map.
  try{const url=localStorage.getItem('transit-url'),attribution=localStorage.getItem('transit-attribution');
    if(url&&attribution&&!p.custom.some(m=>m.url===url))p.custom.push({id:'custom-transit',name:'Transit',url,attribution});
    localStorage.removeItem('transit-url');localStorage.removeItem('transit-attribution');localStorage.setItem('map-prefs',JSON.stringify(p));}catch{}
  return p;})();
const saveMapPrefs=()=>{try{localStorage.setItem('map-prefs',JSON.stringify(mapPrefs));}catch{}};
const allMaps=()=>[...BUILT_IN_MAPS.filter(([id])=>layers[id]).map(([id,name])=>({id,name})),...mapPrefs.custom];
// Never empty: with every available map hidden (only Mapbox shown, before sign-in supplies it; or the last shown custom
// map removed) the first one stands in, so the map still has a base.
const shownMaps=()=>{const all=allMaps(),shown=all.filter(m=>!mapPrefs.hidden.includes(m.id));return shown.length?shown:all.slice(0,1);};
function customLayer(m){return layers[m.id]??=L.tileLayer(m.url,{maxZoom:19,attribution:escapeHtml(m.attribution)});}
function setBase(value){if(!layers[value]&&!mapPrefs.custom.some(m=>m.id===value))return;const m=mapPrefs.custom.find(c=>c.id===value);if(m)customLayer(m);
  layers[layer]?.remove();layer=value;layers[layer].addTo(map);document.body.dataset.base=layer;
  // The 3D view draws its own topo or imagery; a custom map shows as topo there.
  tools?.setBaseLayer(m?'topo':value);seasonImagery?.refresh();document.querySelectorAll('[data-layer]').forEach(b=>b.classList.toggle('selected',b.dataset.layer===layer));}
function renderMaps(){const shown=shownMaps(),picker=document.querySelector('#layers-popover .layer-picker');
  picker.replaceChildren(...shown.map(m=>{const b=document.createElement('button');b.type='button';b.dataset.layer=m.id;b.classList.toggle('selected',m.id===layer);
    const img=document.createElement('span');img.className='layer-image '+(m.url?'custom':m.id);if(m.url)img.textContent=m.name.slice(0,1).toUpperCase();b.append(img,m.name);return b;}));
  if(!shown.some(m=>m.id===layer))setBase(shown[0].id);
  const list=$('map-list');list.replaceChildren(...allMaps().map(m=>{const row=document.createElement('label');row.className='set-row';
    const label=document.createElement('span');label.className='set-label';label.textContent=m.name;if(m.url){const small=document.createElement('small');small.textContent=new URL(m.url.replace(/[{}]/g,'')).hostname;label.append(small);}
    const on=document.createElement('input');on.type='checkbox';on.className='set-switch';on.checked=!mapPrefs.hidden.includes(m.id);on.setAttribute('aria-label',`Show ${m.name} in Map layers`);
    // At least one map stays on.
    on.disabled=on.checked&&shown.length===1;
    on.onchange=()=>{mapPrefs.hidden=on.checked?mapPrefs.hidden.filter(id=>id!==m.id):[...mapPrefs.hidden,m.id];saveMapPrefs();renderMaps();};
    row.append(label);
    if(m.url){const remove=document.createElement('button');remove.type='button';remove.className='set-remove';remove.textContent='Remove';remove.setAttribute('aria-label',`Remove ${m.name}`);
      remove.onclick=async e=>{e.preventDefault();if(!await ask({title:`Remove “${m.name}”?`,message:'It leaves the Map layers menu in this browser. You can add it again later.',confirm:'Remove',danger:true}))return;
        mapPrefs.custom=mapPrefs.custom.filter(c=>c.id!==m.id);mapPrefs.hidden=mapPrefs.hidden.filter(id=>id!==m.id);saveMapPrefs();if(layer===m.id)setBase(shownMaps()[0].id);layers[m.id]?.remove();delete layers[m.id];renderMaps();};
      row.append(remove);}
    row.append(on);return row;}));
  window.dispatchEvent(new CustomEvent('mapschange'));}
document.querySelector('#layers-popover .layer-picker').addEventListener('click',e=>{const b=e.target.closest('[data-layer]');if(b)setBase(b.dataset.layer);});
$('custom-map-add').onclick=()=>{const name=$('custom-map-name').value.trim(),url=$('custom-map-url').value.trim(),attribution=$('custom-map-attribution').value.trim();
  if(!name)return toast('Give the map a name.');
  if(!url.startsWith('https://')||!['{z}','{x}','{y}'].every(s=>url.includes(s)))return toast('HTTPS tile URL needs {z}/{x}/{y}.');
  try{new URL(url.replace(/[{}]/g,''));}catch{return toast('That tile URL is not valid.');}
  if(!attribution)return toast('Add the provider’s required attribution.');
  if(mapPrefs.custom.some(m=>m.url===url))return toast('That map is already added.');
  const m={id:'custom-'+Date.now().toString(36),name,url,attribution};mapPrefs.custom.push(m);saveMapPrefs();
  for(const id of ['custom-map-name','custom-map-url','custom-map-attribution'])$(id).value='';$('add-map').open=false;renderMaps();setBase(m.id);};
renderMaps();
// Some apps export line style as GPX extensions; keep colour and dashes when present.
function gpxStyle(xml){const ext=[...xml.getElementsByTagName('*')];const tag=n=>ext.find(e=>e.localName===n)?.textContent?.trim();const m=/rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(tag('color')||'');return {...(m?{color:'#'+m.slice(1,4).map(v=>Math.min(255,+v).toString(16).padStart(2,'0')).join('')}:{}),...(tag('style')==='dash'?{dashed:true}:{})};}
const escapeXML=s=>String(s).replace(/[<>&"']/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&apos;'}[c]));
// Recorded points keep their times; filled-in (assumed) stretches go in their own track, without invented times.
const gpxTrack=(name,segments,times,activityType)=>`<trk><name>${escapeXML(name)}</name>${activityType?`<type>${escapeXML(activityType)}</type>`:""}${segments.map(seg=>`<trkseg>${seg.map(p=>`<trkpt lat="${p.lat}" lon="${p.lng}">${Number.isFinite(p.altitude)?`<ele>${p.altitude}</ele>`:''}${times&&p.time?`<time>${escapeXML(p.time)}</time>`:''}</trkpt>`).join('')}</trkseg>`).join('')}</trk>`;
function exportGPX(item){if(item.points.length<2)return toast('Add two route points first.');const content=`<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" creator="Route Crafter" xmlns="http://www.topografix.com/GPX/1/1">${(item.checkpoints||[]).map(p=>`<wpt lat="${p.lat}" lon="${p.lng}"><name>${escapeXML(p.name)}</name></wpt>`).join('')}${gpxTrack(item.name,recordedSegments(item),true,item.activityType)}${item.assumed?.length?gpxTrack(item.name+' (filled in, assumed: not recorded)',assumedLines(item),false):''}</gpx>`;const url=URL.createObjectURL(new Blob([content],{type:'application/gpx+xml'}));const a=document.createElement('a');a.href=url;a.download=(item.name||'route').replace(/[^a-z0-9_-]/gi,'-')+'.gpx';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
// Export: one button, a choice of format (GPX for GPS apps and watches, GeoJSON for mapping tools).
{const button=$('export'),menu=$('export-menu'),show=open=>{menu.hidden=!open;button.setAttribute('aria-expanded',String(open));if(open)menu.querySelector('button').focus();};
  button.onclick=()=>show(menu.hidden);
  menu.onclick=e=>{const f=e.target.closest('[data-format]')?.dataset.format;if(!f||button.disabled)return;show(false);const route={...canonical(doc),name:$('route-name').value};if(route.points.length<2)return toast('Add two route points first.');if(f==='gpx')exportGPX(route);else tools.exportGeoJSON(route);};
  menu.onkeydown=e=>{if(e.key==='Escape'){e.stopPropagation();show(false);button.focus();}};
  document.addEventListener('pointerdown',e=>{if(!menu.hidden&&!e.target.closest('.export-wrap'))show(false);},true);}
$('import').onchange=async e=>{const file=e.target.files[0];if(!file)return;try{if(file.size>16*1024*1024)throw Error('GPX must be smaller than 16 MB.');const xml=new DOMParser().parseFromString(await file.text(),'application/xml');if(xml.querySelector('parsererror'))throw Error('This is not a valid GPX file.');// A Route Crafter export of a filled hike has timed recorded tracks plus an untimed filled-in track: import the recorded ones.
const trks=[...xml.querySelectorAll('trk')],timed=t=>{const pts=[...t.querySelectorAll('trkpt')];return pts.length>0&&pts.every(p=>Number.isFinite(Date.parse(p.querySelector('time')?.textContent)));},recordedOnly=trks.length>1&&trks.some(timed)&&trks.some(t=>!timed(t))?trks.filter(timed):null;
const segments=recordedOnly?recordedOnly.flatMap(t=>[...t.querySelectorAll('trkseg')]):xml.querySelectorAll('trkseg');const points=recordedOnly?recordedOnly.flatMap(t=>[...t.querySelectorAll('trkpt')]):[...xml.querySelectorAll('trkpt')];const source=points.length?points:[...xml.querySelectorAll('rtept')];const parsed=source.map(gpxPoint);if(parsed.length<2||parsed.length>100000)throw Error('GPX needs 2–100,000 valid points.');const trackName=xml.querySelector('trk > name, rte > name')?.textContent?.trim().slice(0,120)||file.name.replace(/\.gpx$/i,'');
    // A track with timestamps is a recorded hike: keep it as a track with its times and elevations.
    const times=points.map(p=>p.querySelector('time')?.textContent);
    if(points.length&&times.every(t=>t&&Number.isFinite(Date.parse(t)))&&await ask({title:`Import “${trackName}” as a hike?`,message:`${points.length.toLocaleString()} timed GPS points${segments.length>1?` in ${segments.length} segments, each imported as its own hike`:''}.`,confirm:'Import hike',cancel:'Import as route'})){
      // Each <trkseg> is its own activity, so the gap between segments (a pause, a drive) is not counted as walked
      // and export keeps the break. Ids hash the full canonical segment, so re-importing a file is idempotent.
      const toRecorded=p=>{const raw=p.querySelector('ele')?.textContent?.trim(),ele=raw?Number(raw):NaN;return {...gpxPoint(p),time:new Date(p.querySelector('time').textContent).toISOString(),...(Number.isFinite(ele)?{altitude:ele}:{})};};
      const parts=(segments.length?[...segments].map(seg=>[...seg.querySelectorAll('trkpt')]):[points]).filter(list=>list.length>=2).map(list=>({
        recorded:list.map(toRecorded).sort((a,b)=>Date.parse(a.time)-Date.parse(b.time)),
        activityType:list[0].closest('trk')?.querySelector(':scope > type')?.textContent?.trim().slice(0,80)
      }));
      if(!parts.length)throw Error('No GPX segment has at least two GPS points.');
      let done=0;
      for(const [i,{recorded,activityType}] of parts.entries()){
        const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(recorded.map(p=>[p.lat,p.lng,p.time,p.altitude??null])))))].map(b=>b.toString(16).padStart(2,'0')).join('').slice(0,32);
        const suffix=parts.length>1?` (part ${i+1} of ${parts.length})`:'';
        // A repeat PUT of this GPX id returns the saved activity, including its current name and folder.
        try{await api('activities/gpx-'+digest,'PUT',{name:trackName.slice(0,120-suffix.length)+suffix,points:recorded,checkpoints:[],startedAt:recorded[0].time,endedAt:recorded.at(-1).time,source:'import',activityType});done++;}
        catch(err){if(done)await refresh().catch(()=>{});
          // Without an HTTP response the server may still have stored it; the hashed id makes a retry safe either way.
          if(!err.body)throw Error(`Upload unconfirmed${done?` after ${done} of ${parts.length} parts`:''}: your server could not be reached. Importing the same file again is safe; it will not create duplicates.`);
          throw Error(done?`Imported ${done} of ${parts.length}. Try the file again.`:`Hike not imported: ${err.message} Nothing was saved.`);}
      }
      await refresh();toast(parts.length>1?`Imported ${parts.length} hikes`:'Hike imported.');return;
    }
    // Pauses split a recorded track into segments; a planned route would draw lines across those gaps.
    if(segments.length>1)throw Error('This file has several segments. Import one at a time.');
    if(!await confirmReplace('Replace the current route with this GPX?','Replace'))return;loadDoc({name:xml.querySelector('trk > name, rte > name')?.textContent?.slice(0,120)||file.name.replace(/\.gpx$/i,''),points:parsed,...gpxStyle(xml),checkpoints:[...xml.querySelectorAll('wpt')].map((p,i)=>({...gpxPoint(p),name:(p.querySelector('name')?.textContent||`Waypoint ${i+1}`).slice(0,120)}))});switchTab('plan');fit();toast('Draft imported. Save to sync.');}catch(error){toast(error.message);}finally{e.target.value='';}};
$('server-address').textContent=location.host;$('server-address').title=location.origin;
const identityTitle=$('login-title').textContent,identityHelp=$('login-help').textContent;
const identityAction=$('logout').querySelector('.set-label');
const checkConnectionLabel=identityAction.textContent;
let sessionAuth,signOut,signingOut=false;
function showLogin(auth,message){
  const tokenMode=auth==='token',dialog=$('login-dialog');
  $('login-title').textContent=tokenMode?'Sign in':identityTitle;
  $('login-help').textContent=tokenMode?'Enter this server’s access token.':identityHelp;
  $('token-form').hidden=!tokenMode;
  $('connect-retry').hidden=tokenMode;
  if(!dialog.open || !tokenMode)$('login-error').textContent=tokenMode?'':(message||'Enable Tailscale and retry.');
  if(!dialog.open)dialog.showModal();
}
async function connectIdentity(){const session=await api('session');
  sessionAuth=session.auth;
  document.documentElement.dataset.auth=session.auth;
  signOut=session.auth==='google'?session.signOut:null;
  $('account-provider').textContent=signOut?'Google':'Signed in';
  identityAction.textContent=signOut||sessionAuth==='token'?'Sign out':checkConnectionLabel;
  // Remembered so the vector maps (and their offline packs) are used when the app opens with no signal.
  try{session.vectorBasemap?localStorage.setItem(vectorKey,'1'):localStorage.removeItem(vectorKey);}catch{}
  useVectorBasemaps(!!session.vectorBasemap);
  tools?.setVectorBasemap(!!session.vectorBasemap);
  if(session.mapboxToken&&!layers.mapbox){layers.mapbox=mapboxLayer(session.mapboxToken);renderMaps();tools?.setMapboxToken(session.mapboxToken);}
  // Another person signed in on this device: reopen with their own draft, recording and offline data.
  if(session.user&&session.user.login.toLowerCase()!==login&&recording&&(!recovering||finishing)){identityOk=false;throw Error(`This recording belongs to ${recording.recordedBy||login||'the local account'}. Switch back to finish it.`);}
  if(window.plannerBoot?.account&&session.user?.login.toLowerCase()!==login){
    identityOk=false;clearTimeout(autoTimer);flushLocal();
    window.webkit?.messageHandlers?.routecrafter?.postMessage({type:'accountChanged'});
    throw Error('Account changed.');
  }
  if(rememberLogin(session.user?.login,session.auth==='google'?session.user?.email:null)){identityOk=false;clearTimeout(autoTimer);persist();location.reload();return new Promise(()=>{});}
  // The draft in this browser belongs to whoever is signed in: only now may it be saved to the server.
  const wasLogin=myLogin;identityOk=true;myLogin=session.user?.login.toLowerCase()||'';refreshSharedRoutes();refreshActivity();if(myLogin!==wasLogin)setTimeout(()=>{if(!pointDrag&&!routingBusy)render(false);},0);myColor=session.user?.color||null;syncAccountUnits(api,session.user?.units??null).catch(()=>{});palette=session.palette||[];paintColorChoice();autosaveSoon();const label=signOut?`Signed in as ${myLogin}`:session.user?`${session.user.name} · ${session.user.login}`:session.auth==='token'?'Signed in':'Local development';if(session.user&&document.activeElement!==$('display-name'))$('display-name').value=session.user.name;$('account-identity').textContent=label;$('settings-button').querySelector('span').textContent=session.user?.name||'My account';if($('login-dialog').open)$('login-dialog').close();return session;}
// Units follow the account: a choice is sent as soon as the server answers, and one made on another device is picked
// up when the app comes back to the front.
{const sync=()=>{if(identityOk&&navigator.onLine!==false)syncAccountUnits(api).catch(()=>{});};
  window.addEventListener('unitschosen',sync);window.addEventListener('online',sync);window.addEventListener('server-recovered',sync);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)sync();});}
// The name other people see (Share with, Shared by): saved when the field is left or Enter is pressed.
$('display-name').onchange=async e=>{try{const {name}=await api('me','PUT',{name:e.target.value});e.target.value=name;await connectIdentity();}catch(err){toast(err.message);}};
$('display-name').onkeydown=e=>{if(e.key==='Enter')e.target.blur();};
$('token-form').onsubmit=async e=>{
  e.preventDefault();
  const form=e.currentTarget,input=$('token-input'),submit=form.querySelector('button');
  if(submit.disabled)return;
  submit.disabled=true;
  try{
    const response=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:input.value})});
    const result=await response.json();
    if(!response.ok)throw Error(result.error||'Unable to sign in.');
    input.value='';
    $('login-dialog').close();
    await connectIdentity();
    await refresh();
    await tools.refresh();
  }catch(err){
    if($('login-dialog').open)$('login-error').textContent=err.message;
    else toast(err.message);
  }finally{submit.disabled=false;}
};
$('logout').onclick=async()=>{
  try{
    if(sessionAuth==='token'){
      await api('logout','POST');
      identityOk=false;
      $('account-identity').textContent='Signed out';
      return showLogin('token');
    }
    if(!signOut){await connectIdentity();return toast('Authenticated automatically through Tailscale.');}
    if(signingOut||!flushLocal())return;
    const native=window.webkit?.messageHandlers?.routecrafter;
    if(native){native.postMessage({type:'googleSignOut'});return;}
    // A concurrent API 401 must not race the signed-out notice or skip clearing the cached planner.
    signingOut=true;
    const response=await fetch(signOut,{method:'POST'});
    if(!response.ok||response.url!==location.origin+'/welcome?signedOut=1')throw Error('Could not sign out. Try again.');
    // A later offline navigation on this browser must not open the signed-out member’s cached planner.
    try{
      for(const key of await caches.keys())if(key.startsWith('route-crafter-shell-'))
        await (await caches.open(key)).delete('/',{ignoreSearch:true});
    }catch{}
    location.replace(response.url);
  }catch(e){signingOut=false;toast(e.message);}
};
$('continue-offline').onclick=()=>{$('login-dialog').close();toast(planVisible()?'Offline. Draft saved in this browser.':'Working offline.');};
$('connect-retry').onclick=async()=>{try{await connectIdentity();await refresh();await tools.refresh();toast('Connected through your Tailscale account.');}catch(e){$('login-error').textContent=e.message;}};
let wakeLock=null,recLine=null,recWalk=new WalkedTrack(),recSaved=0,recFull=false,recResumed=false;
// The recording survives a reload from localStorage. A full store stops GPS and offers the in-memory tail for upload.
const recordingPrefix=offlineDatabase+'/recording/';
let recordSlot=null,releaseRecording=null,recovering=false;
const recovered=[],keptShort=[];
function nextRecording(){
  recording=null;recovering=true;setRecFull(false,true);
  while(recovered.length&&!recording){recordSlot=recovered.shift();try{
    const saved=JSON.parse(localStorage.getItem(recordSlot));
    if(saved?.keptShort)keptShort.push(recordSlot);else recording=saved;
  }catch{}}
  $('review-short').hidden=!!recording||!keptShort.length;
  document.body.classList.toggle('pending-recording',!!recording);$('record-label').textContent=recording?'↑ Recover & upload recording':'Start';
}
function forgetRecording(){localStorage.removeItem(recordSlot);tools?.setOverlay3D('recording',null);releaseRecording?.();releaseRecording=null;nextRecording();recStats();}
function ownRecording(){
  $('review-short').hidden=true;recovering=false;recordSlot=recordingPrefix+recording.id;
  // A newly opened tab must not finish a snapshot while this tab is still adding GPS fixes.
  if(navigator.locks){const held=new Promise(resolve=>{releaseRecording=resolve;});navigator.locks.request(recordSlot,()=>held).catch(()=>{});}
}
// A full device store never stops the hike: GPS goes on and the track stays whole in this tab's memory, a banner says so
// for as long as it lasts, and the track is written to the device again as soon as there is room (tried with each fix,
// and every 15 s while paused or stopped).
const storageBanner=Object.assign(document.createElement('div'),{id:'storage-banner',hidden:true,textContent:'Storage full. Keep this page open, then Finish to upload.'});
storageBanner.setAttribute('role','alert');document.body.prepend(storageBanner);
let recRetry=null;
function setRecFull(full,quiet=false){
  if(full===recFull)return;
  recFull=full;
  // Restoring recording storage must not hide the sign-in link for a blocked session exit.
  if(!storageBanner.querySelector('a'))storageBanner.hidden=!full;
  clearInterval(recRetry);recRetry=full?setInterval(saveRecording,15000):null;
  if(!full&&!quiet)toast('Recording storage restored.');
}
function saveRecording(){
  if(!recording)return false;
  recSaved=Date.now();// also paces the retries while the store is full
  const data=JSON.stringify(recording);
  // The trailing JSON whitespace reserves room for fixes received since the last checkpoint; without room for it, the bare track.
  for(const text of [data+(recording.endedAt?'':' '.repeat(8192)),data])try{localStorage.setItem(recordSlot,text);setRecFull(false);return true;}catch{}
  setRecFull(true);return false;
}
// Also run synchronously before a Google 401 navigates or dismisses the native planner.
// Geometry and queued saves already call persist(). Flush debounced typing, and stay here on a failed write.
function flushLocal(){
  if(persistTimer!==null||draftWriteFailed)persist();
  if(watch!==null||recFull)saveRecording();
  return !draftWriteFailed&&!recFull;
}
window.addEventListener('pagehide',flushLocal);
window.routeCrafterHandoff=plannerHandoff(()=>writes.size||routingBusy||pointDrag,flushLocal);
async function keepAwake(on){try{if(on&&!wakeLock&&navigator.wakeLock){wakeLock=await navigator.wakeLock.request('screen');wakeLock.addEventListener('release',()=>wakeLock=null);}else if(!on){await wakeLock?.release();wakeLock=null;}}catch{}}
// Screen wake locks are dropped when the page is hidden; take it back on return.
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')flushLocal();else if(watch!==null)keepAwake(true);});
// Night mode (shell.js) is offered only while a hike is recording.
const signalRecording=active=>window.dispatchEvent(new CustomEvent('recordingchange',{detail:{active}}));
// Finish runs once at a time (a second tap while it asks or uploads waits for the same one), and what it uploads is the
// recording it started with: a hike started after it is never cleared by its upload.
let finishing=null,ignoreFinishUntil=0,shortUnsaved=null;// shortUnsaved: the short recording kept (Keep) while the store was full
function finishRecording(){return finishing??=(recovering?recoverRecording():finishNow()).finally(()=>{finishing=null;});}
async function recoverRecording(){
  const finish=()=>{const latest=localStorage.getItem(recordSlot);if(!latest)return nextRecording();try{recording=JSON.parse(latest);}catch{/* unreadable now: the copy read at load stands */}return finishNow();};
  if(!navigator.locks)return finish();
  return navigator.locks.request(recordSlot,{ifAvailable:true},lock=>{if(lock)return finish();nextRecording();toast('Hike open in another tab.');});
}
async function finishNow(){if(watch!==null){navigator.geolocation.clearWatch(watch);watch=null;}keepAwake(false);signalRecording(false);recTicking(false);$('record').classList.remove('recording');if(!recording)return;
  $('record-pause').hidden=true;
  // Older recordings inherit the owner of their browser storage slot.
  recording.recordedBy??=login;if(!recovering)saveRecording();
  // A recovered recording ends at its last fix, not when the page was reopened.
  if(!recording.endedAt)recording.endedAt=(recovering&&recording.points.at(-1)?.time)||new Date().toISOString();
  if(Date.parse(recording.endedAt)<Date.parse(recording.startedAt))recording.startedAt=recording.points[0]?.time||recording.endedAt;
  // A pause still open at Stop (or on a recovered recording) ends with the track; one after the last fix is dropped.
  recording.pauses=clipPauses(recording.pauses,recording.startedAt,recording.endedAt);saveRecording();
  const walked=trackDistance(recording.points,recording.pauses);
  const moving=(Date.parse(recording.endedAt)-Date.parse(recording.startedAt)-(recording.pauses||[]).reduce((n,q)=>n+Date.parse(q.to)-Date.parse(q.from),0))/1000;
  if(!recording.uploadOffered&&(recording.points.length<2||(moving<45&&walked<40))){
    // Already kept while the store was full: Record only tries to write it again, without asking twice.
    const discard=shortUnsaved!==recording&&await ask({title:'Discard this short recording?',message:recording.points.length<2?'This track has fewer than two GPS fixes. You can keep it on this device.':'You can save this short hike or discard its GPS fixes.',confirm:'Discard',cancel:'Keep',danger:true,focusCancel:true});
    if(discard){forgetRecording();return;}
    if(recording.points.length<2){
      recording.keptShort=true;
      if(!saveRecording()){delete recording.keptShort;shortUnsaved=recording;$('record-label').textContent='↑ Keep short recording';document.body.classList.add('pending-recording');
        toast('Storage full. Keep this page open.');return;}
      shortUnsaved=null;keptShort.push(recordSlot);releaseRecording?.();releaseRecording=null;nextRecording();
      toast('Saved locally. Upload needs two fixes.');return;
    }
  }
  while(!recording.uploadOffered){const name=await ask({title:'Save this hike?',message:`${formatDistance(walked)} in ${formatMinutes(moving/60)}, started ${new Date(recording.startedAt).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})}.`,confirm:'Save',cancel:'Discard',input:{value:recording.name&&recording.name!=='Recorded hike'?recording.name:'',placeholder:'Hike name'}});
    if(name===null){if(await ask({title:'Discard this hike?',message:'The recording is deleted from this browser and cannot be recovered.',confirm:'Discard',danger:true})){forgetRecording();return;}continue;}
    recording.name=name.slice(0,120)||'Recorded hike';recording.uploadOffered=true;saveRecording();}
  try{const session=await api('session');if((session.user?.login.toLowerCase()??'')!==recording.recordedBy)
    throw Error(`This recording belongs to ${recording.recordedBy||'the local account'}. Switch back to upload it.`);}
  catch(e){pendingRecording(e.message);return;}
  const rec=recording;$('record-label').textContent='Uploading…';
  {try{for(const part of recordingParts(rec))await api('activities/'+part.id,'PUT',part);if(recording===rec)forgetRecording();refresh().catch(e=>toast(e.message));toast('Hike saved.');}catch(e){
    pendingRecording(e.status===403?e.message:'Tap Retry upload when connected.');}}
  if(recording===rec||!recording){$('record-label').textContent=recording?'↑ Retry upload':'Start';$('record').classList.remove('recording');}}
$('review-short').onclick=()=>{
  if(recording||finishing||!keptShort.length)return;
  recordSlot=keptShort.shift();recovering=true;
  try{recording=JSON.parse(localStorage.getItem(recordSlot));}catch{}
  if(!recording)return nextRecording();
  $('review-short').hidden=true;finishRecording().catch(e=>pendingRecording(e.message));
};
function pendingRecording(message){
  // Only hand recovery to another tab once the stopped track is on disk.
  if(!recFull){releaseRecording?.();releaseRecording=null;recovering=true;}
  document.body.classList.add('pending-recording');$('record-label').textContent='↑ Retry upload';toast((recFull?'Latest changes are only in this tab. ':'Recording kept in this browser. ')+message);
}
const paused=()=>recording?.pauses?.at(-1)&&!recording.pauses.at(-1).to;
// The start card's live numbers while a hike records: moving time (pauses left out), distance, and climb (3 m dead band).
let recTimer=null;
function recStats(){const r=recording,clock=ms=>{const t=Math.max(0,Math.round(ms/1000)),h=Math.floor(t/3600),m=Math.floor(t/60)%60,x=String(t%60).padStart(2,'0');return h?`${h}:${String(m).padStart(2,'0')}:${x}`:`${m}:${x}`;};
  if(!r||watch===null&&!paused()){$('rec-time').textContent='0:00';$('rec-distance').textContent=formatDistance(0);$('rec-gain').textContent='+'+formatElevation(0);return;}
  const now=paused()?Date.parse(r.pauses.at(-1).from):Date.now(),stopped=(r.pauses||[]).filter(q=>q.to).reduce((n,q)=>n+Date.parse(q.to)-Date.parse(q.from),0);
  $('rec-time').textContent=clock(now-Date.parse(r.startedAt)-stopped);$('rec-distance').textContent=formatDistance(recWalk.distance);
  $('rec-gain').textContent=recWalk.reference==null?'—':'+'+formatElevation(recWalk.gain);}
queueMicrotask(()=>recStats());// zeros in the chosen units until a hike records
function recTicking(on){clearInterval(recTimer);recTimer=on?setInterval(recStats,1000):null;recStats();}
function recordLabel(){$('record-label').textContent='Finish';$('record').classList.add('recording');$('record-pause').textContent=paused()?'Resume':'Pause';recStats();}
let terrainQueue=Promise.resolve();
function replayBrowserTrack(){
  return measureWalk(recording.points.map(p=>({...p,altitude:p.terrainAltitude})),recording.pauses);
}
function startWatch(){watch=navigator.geolocation.watchPosition(p=>{if(!recording||watch===null||paused()||p.coords.accuracy>50)return;
    // Per fix: extend the line and the running distance. The whole track is written to storage at most every 5 s
    // (and when the page is hidden), because serializing it on every fix grows quadratically over a long hike.
    // The first fix after Resume starts a new segment: it is not joined to the point before the pause.
    const q={lat:p.coords.latitude,lng:p.coords.longitude,altitude:p.coords.altitude,speed:p.coords.speed,accuracy:p.coords.accuracy,time:new Date(p.timestamp).toISOString()};groupRecorder.fix?.(p);
    if(recResumed)recWalk.resume();
    const accepted=recWalk.add({...q,altitude:null}), hike=recording, measured=recWalk, segment=recording.pauses.length;
    if(accepted){
      const height=elevationAt(q.lat,q.lng).catch(()=>null);
      terrainQueue=terrainQueue.then(async()=>{
        const value=await height;
        if(!Number.isFinite(value)||recording!==hike)return;
        q.terrainAltitude=value;
        if(recWalk===measured && recording.pauses.length===segment)measured.addHeight(value);
        else recWalk=replayBrowserTrack();
        recStats();
      }).catch(()=>{});
    }
    recording.points.push(q);
    if(Date.now()-recSaved>=5000){
      tools?.setOverlay3D('recording',{lines:trackSegments(recording.points,recording.pauses).map(s=>({coords:s.map(p=>[p.lng,p.lat]),color:'#c06942',width:4}))});
      saveRecording();
    }
    if(recLine&&track.hasLayer(recLine)&&!recResumed)recLine.addLatLng([q.lat,q.lng],recLine.getLatLngs().at(-1));else{track.clearLayers();recLine=L.polyline(trackSegments(recording.points,recording.pauses).map(s=>s.map(r=>[r.lat,r.lng])),{color:'#c06942',weight:4}).addTo(track);}
    recResumed=false;recordLabel();},e=>{
    // Timeouts and lost fixes are transient while hiking; keep watching quietly.
    if(e.code===1){toast('Location revoked. Recording stopped, saved locally.');finishRecording();}
    else if(e.code===2)toast('GPS lost. Recording stays active.');
  },{enableHighAccuracy:true,maximumAge:0,timeout:30000});}
$('record').onclick=async()=>{if(recording){if(performance.now()<ignoreFinishUntil)return;
    // Stopping navigation ends the hike: asked first (2026-11-21). Recovering a recording left behind is not.
    if(!recovering&&(watch!==null||paused())){if(!await ask({title:'Stop navigating and finish this hike?',message:'Recording stops and the hike is saved.',confirm:'Finish hike',cancel:'Keep going'}))return;
      // In a group hike: asked once whether to leave it too (a lead's leaving hands the lead on).
      await groupRecorder.finishing?.().catch(()=>{});}
    if(recording)return finishRecording();return;}if(!window.isSecureContext)return toast('Location recording needs HTTPS (or localhost).');if(!navigator.geolocation)return toast('GPS is unavailable in this browser.');
  let recordedBy=login;
  $('record').disabled=true;
  try{if(navigator.onLine){const session=await connectIdentity();recordedBy=session.user?.login.toLowerCase()??'';}}
  catch(e){if(!(e instanceof TypeError))return toast(e.message);}
  finally{$('record').disabled=false;}
  if(!recordedBy&&!identityOk)return toast('Connect your account before recording.');
  const followed=recordingRoute();
  recording={recordedBy,id:crypto.randomUUID(),name:followed?.name||'Recorded hike',points:[],checkpoints:[],pauses:[],startedAt:new Date().toISOString(),routeId:followed?.id||null,source:'browser',elevationSource:'terrain'};ownRecording();ignoreFinishUntil=performance.now()+800;recLine=null;recWalk=new WalkedTrack();setRecFull(false,true);recResumed=false;saveRecording();// a full store: recorded in memory, with the banner
  recordLabel();$('record').classList.add('recording');$('record-pause').hidden=false;startWatch();signalRecording(true);
  keepAwake(true);recTicking(true);toast('Recording. Keep this page open.');};
// Pause stops GPS (saving battery) and the clock for moving time; Resume starts a new segment, so a drive or a detour
// while paused is neither drawn nor counted.
$('record-pause').onclick=()=>{if(!recording||watch===null&&!paused())return;const now=new Date().toISOString();
  if(paused()){recording.pauses.at(-1).to=now;recResumed=true;startWatch();keepAwake(true);}
  else{navigator.geolocation.clearWatch(watch);watch=null;(recording.pauses||=[]).push({from:now});toast('Recording paused. GPS off.');}
  saveRecording();recordLabel();};
// A live group hike (live-group.js) drives this recorder: a group pause or resume at the server's time (a pause that
// arrives late keeps the fixes recorded since, inside the pause, so they are not walked), a start only after the hiker
// agrees, and the live numbers shared as vitals. Nothing here ever drops a recorded point.
// 'busy': a recording that is stopped but not yet saved (finishing, asking to save, waiting to recover or upload), when
// no group prompt may appear and no new recording may start. A pause the group started is marked (group:true, dropped
// on upload) so that a group resume never ends a pause the hiker made themselves.
const recDraw=()=>{track.clearLayers();recLine=L.polyline(trackSegments(recording.points,recording.pauses).map(s=>s.map(r=>[r.lat,r.lng])),{color:'#c06942',weight:4}).addTo(track);
  tools?.setOverlay3D('recording',{lines:trackSegments(recording.points,recording.pauses).map(s=>({coords:s.map(p=>[p.lng,p.lat]),color:'#c06942',width:4}))});};
const groupRecorder={
  state:()=>!recording&&!finishing&&!shortUnsaved?'idle':!recording||recovering||finishing?'busy':paused()?'paused':watch!==null?'running':'busy',
  pause(at){if(groupRecorder.state()!=='running')return false;
    const from=pauseStart(at,{startedAt:recording.startedAt,pauses:recording.pauses||[],now:Date.now()});
    navigator.geolocation.clearWatch(watch);watch=null;(recording.pauses||=[]).push({from:new Date(from).toISOString(),group:true});
    recWalk=replayBrowserTrack();recDraw();saveRecording();recordLabel();return true;},
  resume(at){if(groupRecorder.state()!=='paused')return false;const q=recording.pauses.at(-1);if(!groupMayResume(q))return false;
    q.to=new Date(resumeEnd(at,{from:q.from,now:Date.now()})).toISOString();delete q.group;
    recWalk=replayBrowserTrack();recResumed=true;startWatch();keepAwake(true);saveRecording();recordLabel();return true;},
  // A group pause and resume both missed (seen only afterwards): the completed interval goes into the pauses as it was,
  // clipped to the recording and around pauses already there. Its fixes are kept and no longer count as walked.
  interval(from,to){const st=groupRecorder.state();if(st!=='running'&&st!=='paused')return false;
    const next=insertInterval(recording.pauses||[],{from,to},{startedAt:recording.startedAt,now:Date.now()});
    if(next.length===(recording.pauses||[]).length)return false;
    recording.pauses=next;recWalk=replayBrowserTrack();recDraw();saveRecording();recordLabel();return true;},
  start(){if(groupRecorder.state()!=='idle'||document.body.classList.contains('pending-recording'))return false;$('record').click();return true;},
  stats(){const st=groupRecorder.state();if(st!=='running'&&st!=='paused')return null;const r=recording,now=paused()?Date.parse(r.pauses.at(-1).from):Date.now(),stopped=(r.pauses||[]).filter(q=>q.to).reduce((n,q)=>n+Date.parse(q.to)-Date.parse(q.from),0);
    return {distance:recWalk.distance,elevation:r.points.findLast(p=>Number.isFinite(p.terrainAltitude))?.terrainAltitude,movingMs:now-Date.parse(r.startedAt)-stopped};},
  route:()=>recordingRoute(),
  fix:null,finishing:null,
};
try{
  restoreDraft(window.plannerBoot?.draft,previous=>{
    if(!previous.points?.length&&!previous.checkpoints?.length&&!previous.notes)return;
    const copy=unshare(previous);
    copy.id=crypto.randomUUID();copy.lines=ownCopyLines(copy,login);
    delete copy.updatedAt;delete copy.createId;delete copy.draft;
    conflictCopies.push(copy);
    localStorage.setItem(copiesKey,JSON.stringify(conflictCopies));
  });
}catch{toast('Draft kept in previous planner.');}
try{const stored=JSON.parse(localStorage.getItem(draftKey));if(stored?.points&&stored?.checkpoints)loadDoc(stored);}catch{}
try{// Old installations have a single recovery slot. Drain it alongside the per-hike slots.
  if(localStorage.getItem(recordingKey))recovered.push(recordingKey);
  recovered.push(...Object.keys(localStorage).filter(k=>k.startsWith(recordingPrefix)));nextRecording();if(recording){toast('Open Record to recover unfinished hike.');}}catch{}
tools=installTools({map,installMapDrawing,api,toast,getDoc:()=>doc,driveTo,trailheadNear:p=>{const s=canonical(doc).points[0];return s&&!viewedActivity&&metres(s,p)<300?s:null;},forecastAt,poiForecast:(poi,signal)=>poiForecast(path=>api(path,'GET',undefined,{signal}),poi,temperature?.activeTime()),waypointTarget:()=>planVisible()&&activeWeatherRoute()&&(!doc.sharedBy||doc.canEdit||doc.canSuggest)?($('route-name').value||doc.name||'this route'):null,addWaypointAt,getRoutes:()=>routes,getActivities:()=>activities,render,fit,panel,switchTab,closeRoute,closeLoopReason,refreshLibrary:refresh,canReplaceDraft,setDoc:async(value,{derived=false}={})=>{if(routingBusy){toast('Wait for route calculation to finish.');return false;}if(!derived&&!await confirmReplace(`Replace your current route with “${value.name}”?`,'Replace')){toast('Kept your current route.');return false;}loadDoc(value);switchTab('plan');return true;},saveDraft:()=>{editSeq++;persistSoon();autosaveSoon();}});
tools.setBaseLayer(mapPrefs.custom.some(m=>m.id===layer)?'topo':layer);tools.setVectorBasemap(vectorBasemaps);
temperature=installTemperature(map,weatherSchedule);
// Base, Recent or Hike Season imagery (layer panel), dated by the open route's hike start.
const hikeDate=()=>doc.points.length?doc.startTime:null;
seasonImagery=installSeason(map,{hikeDate,tools:()=>tools,trails:trailOverlayLayer,imagery:()=>['satellite','hybrid','mapbox'].includes(layer),
  ground:()=>[L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',{darkable:false,maxZoom:19,attribution:'Imagery © Esri, Maxar, Earthstar Geographics'}),naipLayer()]});
sunDial=installSun({getScene:tools.getScene3D,hikeDate,imagery:tools.photos3D,skyNow:tools.skyNow,toast,onLight:tools.setSunlit});
installPacks({map,toast,api,tools});
const shell=installShell({map,tools,toast,api,fit,prepareShare,routeBetween:async(start,end)=>{
    const route=doc,point=p=>({lat:p.lat,lng:p.lng});
    if(await addAnchor(point(start),'snap')&&doc===route&&await addAnchor(point(end),'snap')&&doc===route)fit();
  },
  paintRoutePace,onRouteProfile:(key,value)=>{
    profiles.set(key,value);
    refreshPaceViews();
  },recordingRoute,setFreeHike:on=>{freeHike=on;},getLogin:()=>myLogin,getActivity:id=>routeActivity.get(id),isShared:id=>routeSharing?.has(id),switchTab,setMode,newRoute,editCopy,hikeGroup:id=>hikeGroupOf.get(id),getDoc:()=>doc,getRoutes:()=>routes,getActivities:()=>activities,refresh,openItem,deleteItem,closeEmptyDraft,exportGPX});
installRecGov({map,api,toast,getScene:tools.getScene3D});
installWater({map,api,toast,getScene:tools.getScene3D});
window.addEventListener('unitschange',()=>{render();renderLibrary();});
// Restore the sheet under the cover. A shortcut or route link owns the first page.
try{const was=localStorage.getItem(planOpenKey);if(was&&!initialHash&&!linkedRoute)window.dispatchEvent(new CustomEvent('show-plan',{detail:was==='1'?'peek':was}));}catch{}
render();
const identity=connectIdentity();
installLiveGroup({map,tools,api,toast,recorder:groupRecorder,getLogin:()=>myLogin,ready:identity});
const launch=window.firstMap;
if(shouldLocateOnLaunch(savedView,initialCamera,linkedRoute,initialHash)&&navigator.geolocation){
  // Ignore a late GPS fix once the hiker has chosen a different view.
  let moved=false;
  const markMoved=e=>{if(!e.resizeOnly)moved=true;};
  map.on('movestart',markMoved);
  window.addEventListener('map-focus',markMoved);
  const stop=()=>{map.off('movestart',markMoved);window.removeEventListener('map-focus',markMoved);};
  (launch?.uncovered||launch?.revealed||Promise.resolve()).then(()=>{
    if(moved){stop();return;}
    navigator.geolocation.getCurrentPosition(p=>{
      stop();
      if(moved)return;
      map.setView([p.coords.latitude,p.coords.longitude],Math.max(map.getZoom(),14));
      $('map-location').textContent='Around your location';
    },stop,{enableHighAccuracy:false,maximumAge:300000,timeout:10000});
  });
}
const libraryError=e=>{if(!$('login-dialog').open)toast(e.message);};
const libraryReady=identity.then(async()=>{
  await refresh();
  tools.refresh().catch(libraryError);
},e=>{
  if(e instanceof TypeError||e.status>=500)return restoreLibrary(e,libraryRevision,false);
  throw e;
});
libraryReady.catch(libraryError);
const destination=initialHash.match(/^#(?:navigate$|new-route$|hike\/[a-zA-Z0-9_-]{1,100}$)/)?shell.openInitialPage():tools.openInitialRoute(linkedRoute,libraryReady);
// The saved Mapbox camera starts immediately with satellite imagery while the session supplies its token.
if(initialCamera?.base==='mapbox')identity.then(()=>{
  if(tools.getBaseLayer()==='mapbox'&&shownMaps().some(m=>m.id==='mapbox'))setBase('mapbox');
}).catch(()=>{});
const destinationReady=Promise.all([destination,initialCamera?.base==='mapbox'?identity.catch(()=>{}):null]);
if(initialCamera)tools.open3DAt(initialCamera,destinationReady);
else destinationReady.then(()=>{
  if(launch?.pending)launch.watch(map._ml,()=>{
    const active=layers[layer],base=active.getLayers?.()[0]||active;
    return base._id||'protomaps';
  });
});
window.addEventListener('beforeunload',e=>{if(draftWriteFailed||watch!==null||(recFull&&recording)){e.preventDefault();e.returnValue='';}});
