// The flat map runs on MapLibre (the same engine as the 3D view: vector basemaps, smooth zoom). The planner was
// written against Leaflet, so this module provides the small part of Leaflet's API it uses (`L.map`, polylines,
// markers, tile layers, groups, popups …) drawn with MapLibre sources, layers and markers. It is installed as the
// global `L` before the app's modules run.
//
// Zoom levels keep Leaflet's numbering (256 px tiles): Leaflet zoom z is MapLibre zoom z − 1.
import * as gl from '/maplibre/maplibre-gl.mjs';

const R=6371000,rad=d=>d*Math.PI/180;
let seq=0;const uid=p=>`${p}-${++seq}`;

// ---- Coordinates ----
// Screen/world pixel points with Leaflet's arithmetic.
class Point{constructor(x,y){this.x=+x;this.y=+y;}
  add(p){p=point(p);return new Point(this.x+p.x,this.y+p.y);}subtract(p){p=point(p);return new Point(this.x-p.x,this.y-p.y);}
  multiplyBy(k){return new Point(this.x*k,this.y*k);}divideBy(k){return new Point(this.x/k,this.y/k);}
  round(){return new Point(Math.round(this.x),Math.round(this.y));}distanceTo(p){p=point(p);return Math.hypot(p.x-this.x,p.y-this.y);}}
// An event that began on a DOM marker. MapLibre's touch long-press makes a synthetic contextmenu with no target, so
// the element under the finger is looked up instead.
export const onMarker=e=>{
  const o=e?.originalEvent||e;
  // The 500 ms map menu uses the initial touch position, even if the lifted pin has moved away.
  if(e?.type==='contextmenu'&&!o.target&&e.target?.getContainer?.().querySelector('.saved-waypoint.lifted'))return true;
  const el=o?.target instanceof Element?o.target:Number.isFinite(o?.clientX)?document.elementFromPoint(o.clientX,o.clientY):null;
  return !!el?.closest?.('.maplibregl-marker');
};
// The direction chevron for lines with arrows: drawn once per map (and again if a new style drops it), pointing along +x.
export function chevron(ml){const make=()=>{if(ml.hasImage('rc-chevron'))return;const c=document.createElement('canvas');c.width=c.height=16;const g=c.getContext('2d');g.lineCap=g.lineJoin='round';
  // A crisp white chevron (about 6×7 px on screen) that sits inside a 10 px route line.
  g.lineWidth=4;g.strokeStyle='#ffffff';g.beginPath();g.moveTo(5.5,2.5);g.lineTo(11,8);g.lineTo(5.5,13.5);g.stroke();
  ml.addImage('rc-chevron',g.getImageData(0,0,16,16),{pixelRatio:2});};
  make();if(!ml._rcChevron){ml._rcChevron=true;ml.on('styleimagemissing',e=>{if(e.id==='rc-chevron')make();});}}
// The parking icon, drawn on first use in each map (and again if a new style drops it): an 8 px disk with a white
// ring and a bold white P, at twice the pixel density.
export function parkingImage(ml){const make=()=>{if(ml.hasImage('rc-parking'))return;const s=2,r=8*s,w=Math.ceil((r+1.5*s)*2),c=document.createElement('canvas');c.width=c.height=w;
  const g=c.getContext('2d'),m=w/2;g.beginPath();g.arc(m,m,r,0,Math.PI*2);g.fillStyle='#2f6fb3';g.fill();g.lineWidth=1.5*s;g.strokeStyle='#fff';g.stroke();
  g.fillStyle='#fff';g.font=`600 ${13*s}px -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif`;g.textAlign='center';g.textBaseline='middle';g.fillText('P',m,m+.5*s);
  ml.addImage('rc-parking',g.getImageData(0,0,w,w),{pixelRatio:s});};
  // Added up front and again after every style change: tiles laid out before a missing-image request is answered
  // kept no icon until something forced a redraw.
  const ensure=()=>{try{make();}catch{}};
  if(!ml._rcParking){ml._rcParking=true;ml.on('styleimagemissing',e=>{if(e.id==='rc-parking')ensure();});ml.on('styledata',ensure);}
  ensure();}
const point=(x,y)=>x instanceof Point?x:Array.isArray(x)?new Point(x[0],x[1]):x&&typeof x==='object'?new Point(x.x,x.y):new Point(x,y);
class LatLng{constructor(lat,lng){this.lat=+lat;this.lng=+lng;}
  equals(o){o=latLng(o);return !!o&&Math.abs(o.lat-this.lat)<1e-9&&Math.abs(o.lng-this.lng)<1e-9;}
  distanceTo(o){return distance(this,latLng(o));}
  toString(){return `LatLng(${this.lat}, ${this.lng})`;}}
function latLng(a,b){if(a instanceof LatLng)return a;if(Array.isArray(a))return new LatLng(a[0],a[1]);if(a&&typeof a==='object'&&'lat'in a)return new LatLng(a.lat,a.lng??a.lon);if(a===undefined||a===null)return null;return new LatLng(a,b);}
function distance(a,b){a=latLng(a);b=latLng(b);const x=Math.sin(rad(b.lat-a.lat)/2)**2+Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(rad(b.lng-a.lng)/2)**2;return 2*R*Math.atan2(Math.sqrt(x),Math.sqrt(1-x));}
class LatLngBounds{constructor(a,b){this._sw=null;this._ne=null;if(a)(b?[a,b]:a).forEach(p=>this.extend(p));}
  extend(p){if(p instanceof LatLngBounds){if(p.isValid()){this.extend(p._sw);this.extend(p._ne);}return this;}p=latLng(p);if(!p)return this;
    if(!this._sw){this._sw=new LatLng(p.lat,p.lng);this._ne=new LatLng(p.lat,p.lng);}else{this._sw.lat=Math.min(this._sw.lat,p.lat);this._sw.lng=Math.min(this._sw.lng,p.lng);this._ne.lat=Math.max(this._ne.lat,p.lat);this._ne.lng=Math.max(this._ne.lng,p.lng);}return this;}
  isValid(){return !!this._sw;}getSouthWest(){return this._sw;}getNorthEast(){return this._ne;}
  getWest(){return this._sw.lng;}getEast(){return this._ne.lng;}getSouth(){return this._sw.lat;}getNorth(){return this._ne.lat;}
  getCenter(){return new LatLng((this._sw.lat+this._ne.lat)/2,(this._sw.lng+this._ne.lng)/2);}
  contains(p){p=latLng(p);return p.lat>=this._sw.lat&&p.lat<=this._ne.lat&&p.lng>=this._sw.lng&&p.lng<=this._ne.lng;}
  pad(r){const h=(this._ne.lat-this._sw.lat)*r,w=(this._ne.lng-this._sw.lng)*r;return new LatLngBounds([[this._sw.lat-h,this._sw.lng-w],[this._ne.lat+h,this._ne.lng+w]]);}
  toArray(){return [[this._sw.lng,this._sw.lat],[this._ne.lng,this._ne.lat]];}}
const latLngBounds=(a,b)=>a instanceof LatLngBounds?a:new LatLngBounds(a,b);
const ll2=p=>{p=latLng(p);return [p.lng,p.lat];};
const fromLngLat=v=>new LatLng(v.lat,v.lng);

// ---- Events (Leaflet's on/off/once/fire, with e.target) ----
class Evented{
  on(types,fn,ctx){for(const t of types.split(/\s+/))(this._ev??={})[t]=[...(this._ev?.[t]||[]),{fn,ctx}];this._listen?.(types);return this;}
  off(types,fn){if(!types){this._ev={};return this;}for(const t of types.split(/\s+/))if(this._ev?.[t])this._ev[t]=fn?this._ev[t].filter(h=>h.fn!==fn):[];return this;}
  once(types,fn,ctx){const w=e=>{this.off(types,w);fn.call(ctx,e);};return this.on(types,w,ctx);}
  fire(type,data={}){const e={type,target:this,...data};for(const h of [...(this._ev?.[type]||[])])h.fn.call(h.ctx||this,e);return this;}
  listens(type){return !!this._ev?.[type]?.length;}}

// ---- Layers ----
class Layer extends Evented{
  constructor(options={}){super();this.options={...this.options,...options};}
  addTo(target){target.addLayer(this);return this;}
  remove(){if(this._group)this._group.removeLayer(this);else if(this._map)this._map.removeLayer(this);return this;}
  removeFrom(t){t.removeLayer(this);return this;}
  bindPopup(content,opts){this._popupContent=content;this._popupOpts=opts;if(!this._popupBound){this._popupBound=true;this.on('click',e=>this.openPopup(e.latlng));}return this;}
  openPopup(at){if(!this._map||this._popupContent==null)return this;const c=typeof this._popupContent==='function'?this._popupContent(this):this._popupContent;
    this._map.openPopup(new Popup(this._popupOpts).setLatLng(at||this.getLatLng?.()||this.getBounds?.().getCenter()).setContent(c));return this;}
  closePopup(){this._map?.closePopup();return this;}
  unbindPopup(){this._popupContent=null;return this;}
  bindTooltip(content,opts={}){this._tooltip={content,opts};this._attachTooltip?.();return this;}
  getPane(){return this._map?.getPane(this.options.pane||this._defaultPane);}
}

// A group of layers; added to a map, its members are on that map.
class LayerGroup extends Layer{
  constructor(layers=[],options){super(options);this._layers=new Set();layers.forEach(l=>this.addLayer(l));}
  addLayer(l){if(l._group&&l._group!==this)l._group.removeLayer(l);this._layers.add(l);l._group=this;if(this._map)this._map._add(l);return this;}
  removeLayer(l){if(!this._layers.has(l))return this;this._layers.delete(l);if(l._map)l._map._remove(l);l._group=null;return this;}
  hasLayer(l){return this._layers.has(l);}clearLayers(){for(const l of [...this._layers])this.removeLayer(l);return this;}
  eachLayer(fn,ctx){for(const l of [...this._layers])fn.call(ctx,l);return this;}getLayers(){return [...this._layers];}
  _onAdd(map){for(const l of this._layers)map._add(l);}
  _onRemove(map){for(const l of this._layers)map._remove(l);}
  getBounds(){const b=new LatLngBounds();for(const l of this._layers){if(l.getBounds)b.extend(l.getBounds());else if(l.getLatLng)b.extend(l.getLatLng());}return b;}
  setStyle(s){for(const l of this._layers)l.setStyle?.(s);return this;}
  bringToFront(){for(const l of this._layers)l.bringToFront?.();return this;}}
class FeatureGroup extends LayerGroup{}

// Pane stacking (Leaflet's z-index panes) for MapLibre layers: a layer is inserted below the first layer of a higher pane.
// Analysis overlays (slope, aspect, viewshed …) sit above the basemap and below routes, tracks and markups.
const PANES={basemap:100,tilePane:200,analysisPane:300,overlayPane:400,markerPane:600};

// Vector shapes: each is a GeoJSON source with its own line / fill / circle layers.
class Path extends Layer{
  constructor(options){super({color:'#3388ff',weight:3,opacity:1,fill:false,fillOpacity:.2,interactive:true,lineCap:'round',lineJoin:'round',...options});this._id=uid('path');this._defaultPane='overlayPane';}
  _geojson(){return {type:'Feature',properties:{},geometry:this._geometry()};}
  _dash(){const d=this.options.dashArray;if(!d)return undefined;const w=Math.max(1,this.options.weight||1);return String(d).split(/[\s,]+/).map(Number).filter(Number.isFinite).map(v=>Math.max(.01,v/w));}
  _specs(){const o=this.options,out=[];
    if(o.fill&&this._fillable)out.push({id:this._id+'-fill',type:'fill',paint:{'fill-color':o.fillColor||o.color,'fill-opacity':o.fillOpacity}});
    if(o.stroke!==false)out.push({id:this._id+'-line',type:'line',layout:{'line-cap':o.lineCap,'line-join':o.lineJoin},paint:{'line-color':o.color,'line-width':o.weight,'line-opacity':o.opacity,...(o.offset?{'line-offset':o.offset}:{}),...(this._dash()?{'line-dasharray':this._dash()}:{})}});
    // arrows: small chevrons along the line showing its direction (zoomed in), on the same lane as an offset line.
    if(o.arrows)out.push({id:this._id+'-arrows',type:'symbol',minzoom:13,layout:{'symbol-placement':'line','symbol-spacing':70,'icon-image':'rc-chevron','icon-allow-overlap':true,'icon-ignore-placement':true,'icon-rotation-alignment':'map','icon-size':o.arrowSize||1,'icon-offset':[0,(o.offset||0)/(o.arrowSize||1)]},paint:{'icon-opacity':o.opacity??1}});
    return out;}
  _onAdd(map){this._map=map;if(this.options.arrows)chevron(map._ml);const specs=this._specs();map._ml.addSource(this._id,{type:'geojson',data:this._geojson()});this._layerIds=[];
    for(const spec of specs){map._addStyleLayer({...spec,source:this._id},this.getPaneZ());this._layerIds.push(spec.id);}
    if(this.options.interactive&&this.getPane()?.style.pointerEvents!=='none')map._interactive(this);}
  _onRemove(map){map._uninteractive(this);for(const id of this._layerIds||[])map._removeStyleLayer(id);if(map._ml.getSource(this._id))map._ml.removeSource(this._id);this._layerIds=[];this._map=null;}
  getPaneZ(){const p=this._map.getPane(this.options.pane||'overlayPane');return Number(p?.style.zIndex)||400;}
  _update(){this._map?._ml.getSource(this._id)?.setData(this._geojson());return this;}
  setStyle(s){Object.assign(this.options,s);if(this._map){const map=this._map;this._onRemove(map);this._onAdd(map);}return this;}
  bringToFront(){if(this._map){const map=this._map;this._onRemove(map);this._onAdd(map);}return this;}
  redraw(){return this._update();}
  getElement(){return null;}}
class Polyline extends Path{
  constructor(latlngs,options){super(options);this._latlngs=norm(latlngs);}
  _geometry(){const rings=multi(this._latlngs);return rings.length>1||Array.isArray(this._latlngs[0])?{type:'MultiLineString',coordinates:rings.map(r=>r.map(ll2))}:{type:'LineString',coordinates:(rings[0]||[]).map(ll2)};}
  setLatLngs(l){this._latlngs=norm(l);return this._update();}getLatLngs(){return this._latlngs;}
  addLatLng(p,ring){p=latLng(p);(ring||(Array.isArray(this._latlngs[0])?this._latlngs.at(-1):this._latlngs)).push(p);return this._update();}
  getBounds(){return new LatLngBounds(multi(this._latlngs).flat());}
  getCenter(){return this.getBounds().getCenter();}isEmpty(){return !multi(this._latlngs).flat().length;}}
class Polygon extends Polyline{
  constructor(latlngs,options){super(latlngs,{fill:true,...options});this._fillable=true;}
  _geometry(){const rings=multi(this._latlngs).map(r=>{const c=r.map(ll2);if(c.length&&(c[0][0]!==c.at(-1)[0]||c[0][1]!==c.at(-1)[1]))c.push(c[0]);return c;});return {type:'Polygon',coordinates:rings};}}
// Leaflet's circle is in metres: drawn as a 64-sided polygon.
class Circle extends Path{
  constructor(center,options={}){super({fill:true,...options});this._fillable=true;this._c=latLng(center);this._r=options.radius||10;}
  _geometry(){const pts=[];for(let i=0;i<=64;i++){const a=i/64*2*Math.PI,dLat=this._r*Math.cos(a)/111320,dLng=this._r*Math.sin(a)/(111320*Math.cos(rad(this._c.lat)));pts.push([this._c.lng+dLng,this._c.lat+dLat]);}return {type:'Polygon',coordinates:[pts]};}
  setLatLng(p,r=this._r){this._c=latLng(p);this._r=r;return this._update();}getLatLng(){return this._c;}setRadius(r){this._r=r;return this._update();}getRadius(){return this._r;}
  getBounds(){const dLat=this._r/111320,dLng=this._r/(111320*Math.cos(rad(this._c.lat)));return new LatLngBounds([[this._c.lat-dLat,this._c.lng-dLng],[this._c.lat+dLat,this._c.lng+dLng]]);}}
// A circle of a fixed pixel radius.
class CircleMarker extends Path{
  constructor(center,options={}){super({fill:true,radius:10,...options});this._c=latLng(center);}
  _geometry(){return {type:'Point',coordinates:ll2(this._c)};}
  _specs(){const o=this.options;return [{id:this._id+'-circle',type:'circle',paint:{'circle-radius':o.radius,'circle-color':o.fillColor||o.color,'circle-opacity':o.fill?o.fillOpacity:0,'circle-stroke-color':o.color,'circle-stroke-width':o.stroke===false?0:o.weight,'circle-stroke-opacity':o.opacity}}];}
  setLatLng(p){this._c=latLng(p);return this._update();}getLatLng(){return this._c;}
  setRadius(r){this.options.radius=r;this._map?._ml.setPaintProperty(this._id+'-circle','circle-radius',r);return this;}
  getBounds(){return new LatLngBounds([this._c,this._c]);}}
const isLL=v=>v&&!Array.isArray(v)&&typeof v==='object'&&'lat'in v||Array.isArray(v)&&typeof v[0]==='number';
function norm(l){return isLL(l?.[0])||!l?.length?(l||[]).map(p=>latLng(p)):l.map(r=>norm(r));}
const multi=l=>!l.length?[]:l[0] instanceof LatLng?[l]:l.flatMap(r=>multi(r));

// GeoJSON data with a style; onEachFeature may bind a popup to a feature.
class GeoJSON extends Path{
  constructor(data,options={}){super({fill:true,...(typeof options.style==='object'?options.style:{}),...options});this._fillable=true;this._data=data;this._styleFn=typeof options.style==='function'?options.style:null;this._featurePopups=new Map();
    (data?.features||[]).forEach((f,i)=>{f.properties={...(f.properties||{}),__rc:i};const proxy={feature:f,bindPopup:c=>{this._featurePopups.set(i,c);return proxy;},on:()=>proxy};options.onEachFeature?.(f,proxy);});
    if(this._featurePopups.size)this.on('click',e=>{const i=e.features?.[0]?.properties?.__rc;const c=this._featurePopups.get(i);if(c!=null)this._map.openPopup(new Popup().setLatLng(e.latlng).setContent(typeof c==='function'?c():c));});}
  _geojson(){return this._data;}
  setLineOpacity(opacity){this.options.opacity=opacity;const id=this._id+'-line';if(this._map?._ml.getLayer(id))this._map._ml.setPaintProperty(id,'line-opacity',opacity);return this;}
  // Leaflet's per-feature style function: each feature carries its colour and width, drawn by one data-driven layer.
  _specs(){const fn=this._styleFn;if(!fn)return super._specs();const o=this.options;
    for(const f of this._data?.features||[]){const st=fn(f)||{};f.properties.__color=st.color||o.color;f.properties.__weight=st.weight??o.weight;f.properties.__opacity=st.opacity??o.opacity;}
    const out=[];if(o.fill)out.push({id:this._id+'-fill',type:'fill',filter:['==',['geometry-type'],'Polygon'],paint:{'fill-color':['get','__color'],'fill-opacity':o.fillOpacity}});
    if(o.casing)out.push({id:this._id+'-case',type:'line',layout:{'line-cap':o.lineCap,'line-join':o.lineJoin},paint:{'line-color':o.casing,'line-width':['+',['get','__weight'],3],'line-opacity':['*',.9,['get','__opacity']]}});
    out.push({id:this._id+'-line',type:'line',layout:{'line-cap':o.lineCap,'line-join':o.lineJoin},paint:{'line-color':['get','__color'],'line-width':['get','__weight'],'line-opacity':['get','__opacity']}});return out;}
  getBounds(){const b=new LatLngBounds();const walk=c=>typeof c[0]==='number'?b.extend([c[1],c[0]]):c.forEach(walk);for(const f of this._data?.features||[])if(f.geometry)walk(f.geometry.coordinates);return b;}}

// Raster tiles from a URL template ({z}/{x}/{y}, {r} for retina).
// Dark mode for paper maps (USGS topo, OpenStreetMap): brightness inverted, hues turned back, colour softened, so
// white paper turns charcoal and green stays green. Photos (darkable:false) are left alone.
const DARK_TILE={'raster-brightness-min':.9,'raster-brightness-max':.07,'raster-hue-rotate':180,'raster-saturation':-.25,'raster-contrast':0};
const LIGHT_TILE={'raster-brightness-min':0,'raster-brightness-max':1,'raster-hue-rotate':0,'raster-saturation':0,'raster-contrast':0};
const darkPaint=(map,layer)=>map._darkTiles&&layer.options.darkable!==false?DARK_TILE:{};
class TileLayer extends Layer{
  constructor(url,options={}){super({tileSize:256,opacity:1,minZoom:0,maxZoom:22,...options});this._url=url;this._id=uid('tiles');this._defaultPane='tilePane';}
  _source(){const o=this.options,src={type:'raster',tiles:[this._url.replace('{r}',devicePixelRatio>1?'@2x':'')],tileSize:o.tileSize};
    if(o.maxNativeZoom!==undefined)src.maxzoom=o.maxNativeZoom;
    if(o.bounds){const b=latLngBounds(o.bounds);src.bounds=[b.getWest(),b.getSouth(),b.getEast(),b.getNorth()];}
    if(o.attribution)src.attribution=o.attribution;return src;}
  _opacity(){return this.options.className==='hybrid-topo'?hybrid():this.options.opacity;}
  _onAdd(map){this._map=map;map._ml.addSource(this._id,this._source());(map._tiles||=new Set()).add(this);
    map._addStyleLayer({id:this._id,type:'raster',source:this._id,minzoom:Math.max(0,this.options.minZoom-1),paint:{'raster-opacity':this._opacity(),'raster-fade-duration':150,...darkPaint(map,this)}},Number(map.getPane(this.options.pane||'tilePane')?.style.zIndex)||200);
    if(this.options.className==='hybrid-topo'){this._blend=()=>map._ml.getLayer(this._id)&&map._ml.setPaintProperty(this._id,'raster-opacity',hybrid());window.addEventListener('hybridblend',this._blend);}}
  _onRemove(map){map._tiles?.delete(this);if(this._blend)window.removeEventListener('hybridblend',this._blend);map._removeStyleLayer(this._id);if(map._ml.getSource(this._id))map._ml.removeSource(this._id);this._map=null;}
  setOpacity(v){this.options.opacity=v;this._map?._ml.setPaintProperty(this._id,'raster-opacity',v);return this;}
  setUrl(url){this._url=url;if(this._map){const m=this._map;this._onRemove(m);this._onAdd(m);}return this;}
  redraw(){return this.setUrl(this._url);}}
// WMS overlays (Leaflet's L.tileLayer.wms): a GetMap request per 256 px tile, MapLibre filling in each tile's box.
function wms(url,o={}){const {layers='',styles='',format='image/png',transparent=false,version='1.1.1',...rest}=o;
  const q=new URLSearchParams({service:'WMS',request:'GetMap',version,layers,styles,format,transparent:String(!!transparent),width:'256',height:'256',[version>='1.3'?'crs':'srs']:'EPSG:3857'});
  return new TileLayer(`${url}${url.includes('?')?'&':'?'}${q}&bbox={bbox-epsg-3857}`,rest);}
const hybrid=()=>{const v=parseFloat(getComputedStyle(document.body).getPropertyValue('--hybrid-topo'));return Number.isFinite(v)?v:.5;};

// Tiles drawn by code (createTile → canvas or image): served to MapLibre through a per-layer protocol.
class GridLayer extends Layer{
  constructor(options={}){super({tileSize:256,opacity:1,...options});this._id=uid('grid');this._defaultPane='analysisPane';}
  createTile(){return document.createElement('canvas');}
  _onAdd(map){this._map=map;const proto=this._id.replace(/[^a-z0-9]/g,'');
    gl.addProtocol(proto,async params=>{const [,z,x,y]=params.url.match(/(\d+)\/(\d+)\/(\d+)$/).map(Number);const el=await new Promise((resolve,reject)=>{let sync;const done=(err,tile)=>err?reject(err):resolve(tile||sync);sync=this.createTile({x,y,z},done);if(this.createTile.length<2)resolve(sync);});
      const c=el instanceof HTMLCanvasElement?el:Object.assign(document.createElement('canvas'),{width:256,height:256});if(!(el instanceof HTMLCanvasElement))c.getContext('2d').drawImage(el,0,0,256,256);
      const blob=await new Promise(r=>c.toBlob(r,'image/png'));return {data:await blob.arrayBuffer()};});
    this._proto=proto;map._ml.addSource(this._id,{type:'raster',tiles:[`${proto}://t/{z}/{x}/{y}`],tileSize:256,...(this.options.maxNativeZoom!==undefined?{maxzoom:this.options.maxNativeZoom}:{}),...(this.options.attribution?{attribution:this.options.attribution}:{})});
    map._addStyleLayer({id:this._id,type:'raster',source:this._id,minzoom:Math.max(0,(this.options.minZoom??0)-1),paint:{'raster-opacity':this.options.opacity,'raster-fade-duration':0}},Number(map.getPane(this.options.pane||this._defaultPane)?.style.zIndex)||300);}
  _onRemove(map){map._removeStyleLayer(this._id);if(map._ml.getSource(this._id))map._ml.removeSource(this._id);gl.removeProtocol(this._proto);this._map=null;}
  setOpacity(v){this.options.opacity=v;this._map?._ml.setPaintProperty(this._id,'raster-opacity',v);return this;}
  redraw(){if(this._map){const m=this._map;this._onRemove(m);this._onAdd(m);}return this;}}
GridLayer.extend=TileLayer.extend=function(proto){const Base=this;class Ext extends Base{}Object.assign(Ext.prototype,proto);if(Base===TileLayer)Object.setPrototypeOf(Ext.prototype,GridLayer.prototype);return Ext;};

class ImageOverlay extends Layer{
  constructor(url,bounds,options={}){super({opacity:1,...options});this._url=url;this._b=latLngBounds(bounds);this._id=uid('image');this._defaultPane='analysisPane';}
  _onAdd(map){this._map=map;const b=this._b;map._ml.addSource(this._id,{type:'image',url:this._url,coordinates:[[b.getWest(),b.getNorth()],[b.getEast(),b.getNorth()],[b.getEast(),b.getSouth()],[b.getWest(),b.getSouth()]]});
    map._addStyleLayer({id:this._id,type:'raster',source:this._id,paint:{'raster-opacity':this.options.opacity,'raster-fade-duration':0}},Number(map.getPane(this.options.pane||this._defaultPane)?.style.zIndex)||300);}
  _onRemove(map){map._removeStyleLayer(this._id);if(map._ml.getSource(this._id))map._ml.removeSource(this._id);this._map=null;}
  getBounds(){return this._b;}setOpacity(v){this.options.opacity=v;this._map?._ml.setPaintProperty(this._id,'raster-opacity',v);return this;}}

// A whole vector basemap (sources + many layers) as one switchable layer: see basemap.js.
class StyleLayers extends Layer{
  // `z`: where in the drawing order (a pane's z-index); the basemap's by default, higher for an overlay such as trails.
  constructor(build,{z=PANES.basemap}={}){super();this._build=build;this._z=z;this._ids=[];this._sources=[];}
  async _onAdd(map){this._map=map;const token=this._token={};const spec=await this._build(map._ml);if(this._token!==token||this._map!==map)return;
    for(const [id,src] of Object.entries(spec.sources))if(!map._ml.getSource(id)){map._ml.addSource(id,src);this._sources.push(id);}
    for(const [i,l] of spec.layers.entries()){const id='bm-'+l.id;map._addStyleLayer({...l,id},i<(spec.ground??0)?this._z:this._z+(spec.ground?.5:0));this._ids.push(id);}
    // Others may draw copies of these layers (the bridges over a route, see crossings.js): tell them it is ready.
    window.dispatchEvent(new CustomEvent('basemaplayers'));}
  // Any other layer still drawing from these sources goes with them (a source in use cannot be removed).
  _onRemove(map){this._token=null;for(const id of this._ids)map._removeStyleLayer(id);for(const l of map._ml.getStyle()?.layers||[])if(this._sources.includes(l.source))map._removeStyleLayer(l.id);for(const id of this._sources)if(map._ml.getSource(id))map._ml.removeSource(id);this._ids=[];this._sources=[];this._map=null;}}

// DOM markers (divIcon).
class DivIcon{constructor(options={}){this.options={iconSize:[12,12],className:'leaflet-div-icon',...options};}}
class Marker extends Layer{
  constructor(at,options={}){super({icon:new DivIcon(),interactive:true,keyboard:true,draggable:false,...options});this._ll=latLng(at);this._defaultPane='markerPane';}
  _el(){const o=this.options,icon=o.icon.options,el=document.createElement('div');el.className=`leaflet-marker-icon ${icon.className||''}`+(o.draggable?' leaflet-marker-draggable':'')+(o.interactive?' leaflet-interactive':'');
    if(icon.html instanceof Node)el.append(icon.html);else if(icon.html!=null)el.innerHTML=icon.html;
    const size=icon.iconSize;if(size){el.style.width=size[0]+'px';el.style.height=size[1]+'px';}
    if(o.title)el.title=o.title;if(o.keyboard&&o.interactive)el.tabIndex=0;if(!o.interactive)el.style.pointerEvents='none';if(o.opacity!==undefined)el.style.opacity=o.opacity;
    return el;}
  _anchor(){const icon=this.options.icon.options,a=icon.iconAnchor||(icon.iconSize?[icon.iconSize[0]/2,icon.iconSize[1]/2]:[0,0]);return [-a[0],-a[1]];}
  _onAdd(map){this._map=map;const el=this._element=this._el();
    this._m=new gl.Marker({element:el,anchor:'top-left',offset:this._anchor(),draggable:!!this.options.draggable}).setLngLat(ll2(this._ll)).addTo(map._ml);
    // The marker's own wrapper gets the stacking order (MapLibre positions the element itself).
    el.style.zIndex=String(600+(this.options.zIndexOffset||0)+(this.options.draggable?1:0));
    // Presses must reach the map (MapLibre starts marker drags from them); a click or right-click on a marker is the marker's alone.
    if(this.options.interactive){for(const t of ['dblclick','contextmenu'])el.addEventListener(t,e=>{e.stopPropagation();if(t==='contextmenu')e.preventDefault();});
      el.addEventListener('click',e=>{e.stopPropagation();this.fire('click',{latlng:this._ll,originalEvent:e});});
      el.addEventListener('mouseenter',e=>this.fire('mouseover',{originalEvent:e}));el.addEventListener('mouseleave',e=>this.fire('mouseout',{originalEvent:e}));}
    this._m.on('dragstart',()=>{this._dragging=true;map._ml.getContainer().classList.add('leaflet-dragging');this.fire('dragstart');});
    this._m.on('drag',()=>{this._ll=fromLngLat(this._m.getLngLat());this.fire('drag',{latlng:this._ll});});
    this._m.on('dragend',()=>{this._ll=fromLngLat(this._m.getLngLat());map._ml.getContainer().classList.remove('leaflet-dragging');this.fire('dragend',{latlng:this._ll});setTimeout(()=>{this._dragging=false;},0);});
    this._attachTooltip();}
  _onRemove(){this._tip?.remove();this._m?.remove();this._m=null;this._element=null;this._map=null;}
  _attachTooltip(){if(!this._element||!this._tooltip)return;const {content}=this._tooltip,el=this._element;
    el.addEventListener('mouseenter',()=>{if(this._dragging)return;this._tip?.remove();const node=document.createElement('div');if(content instanceof Node)node.append(content.cloneNode(true));else node.textContent=String(content);
      this._tip=new gl.Popup({closeButton:false,closeOnClick:false,className:'leaflet-tooltip-popup',offset:[0,this._anchor()[1]]}).setLngLat(ll2(this._ll)).setDOMContent(node).addTo(this._map._ml);});
    el.addEventListener('mouseleave',()=>{this._tip?.remove();this._tip=null;});}
  setLatLng(p){this._ll=latLng(p);this._m?.setLngLat(ll2(this._ll));return this;}getLatLng(){return this._ll;}
  setIcon(icon){this.options.icon=icon;if(this._map){const m=this._map;this._onRemove(m);this._onAdd(m);}return this;}
  setOpacity(v){this.options.opacity=v;if(this._element)this._element.style.opacity=v;return this;}
  setZIndexOffset(z){this.options.zIndexOffset=z;if(this._element)this._element.style.zIndex=String(600+z);return this;}
  getElement(){return this._element;}
  get dragging(){const m=()=>this._m;return {enable:()=>{this.options.draggable=true;m()?.setDraggable(true);},disable:()=>{this.options.draggable=false;m()?.setDraggable(false);},enabled:()=>!!this.options.draggable};}}

// Popups (map menu, markup details).
class Popup extends Layer{
  constructor(options={}){super(options);this._ll=null;this._content='';}
  setLatLng(p){this._ll=latLng(p);this._p?.setLngLat(ll2(this._ll));return this;}getLatLng(){return this._ll;}
  setContent(c){this._content=c;if(this._p)this._apply();return this;}
  _apply(){if(this._content instanceof Node)this._p.setDOMContent(this._content);else this._p.setHTML(String(this._content));}
  openOn(map){map.openPopup(this);return this;}
  _open(map){this._map=map;this._p=new gl.Popup({maxWidth:(this.options.maxWidth||300)+'px',className:'rc-popup',offset:10,focusAfterOpen:false,closeOnClick:false}).setLngLat(ll2(this._ll));this._apply();this._content?.addEventListener?.('forecast-ready',()=>this._p?.setLngLat(ll2(this._ll)),{once:true});this._p.on('close',()=>{this._content?.dispatchEvent?.(new Event('popup-closed'));if(map._popup===this)map._popup=null;});this._p.addTo(map._ml);}
  _close(){this._p?.remove();this._p=null;}
  remove(){this._map?.closePopup(this);return this;}isOpen(){return !!this._p;}}

// ---- Map ----
class LMap extends Evented{
  constructor(id,options={}){super();this._container=typeof id==='string'?document.getElementById(id):id;this.options=options;this._panes={};this._order=[];this._layers=new Set();this._hits=new Map();
    this._ml=new gl.Map({container:this._container,style:{version:8,sources:{},layers:[{id:'rc-background',type:'background',paint:{'background-color':'#eef0ea'}}],
        glyphs:`${location.origin}/api/basemap-assets/fonts/{fontstack}/{range}.pbf`,sprite:`${location.origin}/api/basemap-assets/sprites/v4/light`},
      center:[options.center?.[1]??0,options.center?.[0]??0],zoom:Math.max(0,(options.zoom??3)-1),bearing:options.bearing??0,maxZoom:19,minZoom:1,dragRotate:false,pitchWithRotate:false,touchPitch:false,maxPitch:0,attributionControl:{compact:true},fadeDuration:150,
      doubleClickZoom:options.doubleClickZoom!==false,cooperativeGestures:false});parkingImage(this._ml);
    // A two-finger twist turns the map (the compass appears and faces north again: tools.js); pinch still zooms.
    this._ml.keyboard.disableRotation();
    this._container.classList.add('leaflet-container','rc-map');
    // Map credits are required (OpenStreetMap, USGS, Protomaps), but they start folded into the ⓘ on small screens: a tap
    // shows them. MapLibre opens them on load.
    const fold=()=>{this._container.querySelectorAll('.maplibregl-compact-show').forEach(e=>{e.classList.remove('maplibregl-compact-show');e.removeAttribute('open');});};this._ml.once('idle',fold);this._ml.once('load',()=>setTimeout(fold,600));
    this.dragging={enable:()=>this._ml.dragPan.enable(),disable:()=>this._ml.dragPan.disable(),enabled:()=>this._ml.dragPan.isEnabled()};
    this.doubleClickZoom={enable:()=>this._ml.doubleClickZoom.enable(),disable:()=>this._ml.doubleClickZoom.disable()};
    this.scrollWheelZoom={enable:()=>this._ml.scrollZoom.enable(),disable:()=>this._ml.scrollZoom.disable()};
    this._ready=new Promise(r=>this._ml.on('load',r));this._loaded=false;this._ml.on('load',()=>{this._loaded=true;for(const fn of this._pending.splice(0))fn();});this._pending=[];
    const wrap=e=>({latlng:e.lngLat?fromLngLat(e.lngLat):undefined,containerPoint:e.point?new Point(e.point.x,e.point.y):undefined,originalEvent:e.originalEvent});
    // Events that start on a DOM marker belong to the marker (MapLibre still sees them, to drag markers).
    // Lifting the finger after a touch long-press can also produce a click: it must not close the menu just opened or
    // add a route point. A map click closes the open popup, as in Leaflet.
    this._container.addEventListener('pointerdown',e=>{if(!e.isPrimary)return;this._quietUntil=0;this._dismiss=!!this._popup;
      if(this._dismiss||e.target!==this._ml.getCanvas())return;
      // MapLibre's layer events wrap mouse/touch events. Bend drags need the native pointer id through release.
      const paths=[...this._hits].filter(([p])=>p.listens('pointerdown'));if(!paths.length)return;
      const at=this.mouseEventToContainerPoint(e),hit=this._ml.queryRenderedFeatures([at.x,at.y],{layers:paths.flatMap(([,ids])=>ids)})[0];
      paths.find(([,ids])=>ids.includes(hit?.layer.id))?.[0].fire('pointerdown',{latlng:this.containerPointToLatLng(at),originalEvent:e});
    },true);
    for(const t of ['click','dblclick','contextmenu','mousemove','mousedown','mouseup','mouseout','mouseover']){this._ml.on(t,e=>{if(t!=='mousemove'&&t!=='mouseup'&&onMarker(e))return;
      if(t==='contextmenu'){this._quietUntil=Date.now()+700;if(this._consumed(e,'contextmenu'))return;}
      if(t==='click'){if(Date.now()<(this._quietUntil||0))return;if(this._dismiss||this._popup){this._dismiss=true;this.closePopup();return;}if(this._consumed(e))return;}
      this.fire(t,wrap(e));});}
    for(const [a,b] of [['movestart','movestart'],['move','move'],['moveend','moveend'],['zoomstart','zoomstart'],['zoom','zoom'],['zoomend','zoomend'],['dragstart','dragstart'],['drag','drag'],['dragend','dragend'],['resize','resize']])this._ml.on(a,e=>this.fire(b,{resizeOnly:!!e.rcResize||!!e[0]?.contentRect}));
  }
  /** Dark mode for paper-map tiles (USGS topo, OpenStreetMap); photo layers marked darkable:false stay as they are. */
  setDarkTiles(on){this._darkTiles=!!on;for(const t of this._tiles||[]){if(t.options.darkable===false||!this._ml.getLayer(t._id))continue;for(const [k,v] of Object.entries(on?DARK_TILE:LIGHT_TILE))this._ml.setPaintProperty(t._id,k,v);}return this;}
  // MapLibre must have its style loaded before sources and layers can be added; until then additions wait.
  _whenLoaded(fn){if(this._loaded)fn();else this._pending.push(fn);}
  _add(layer){if(layer._map===this&&!layer._pendingAdd)return;layer._map=this;this._layers.add(layer);
    if(layer instanceof LayerGroup){layer._onAdd(this);layer.fire('add');return;}
    if(layer instanceof Marker){layer._onAdd(this);layer.fire('add');return;}
    layer._pendingAdd=true;this._whenLoaded(()=>{if(!layer._pendingAdd)return;layer._pendingAdd=false;layer._onAdd(this);layer.fire('add');});}
  _remove(layer){if(layer._map!==this)return;this._layers.delete(layer);if(layer._pendingAdd){layer._pendingAdd=false;layer._map=null;return;}layer._onRemove(this);layer._map=null;layer.fire('remove');}
  addLayer(l){if(l instanceof Popup)return this.openPopup(l);if(l._group){l._group.removeLayer(l);}this._add(l);return this;}
  removeLayer(l){if(l instanceof Popup)return this.closePopup(l);if(l._group)l._group.removeLayer(l);else this._remove(l);return this;}
  hasLayer(l){return l?._map===this;}
  eachLayer(fn){for(const l of this._layers)fn(l);return this;}
  // Ordered style layers: each new one goes just below the first existing layer of a higher pane.
  _addStyleLayer(spec,z){const before=this._order.find(o=>o.z>z);this._ml.addLayer(spec,before?.id);const i=before?this._order.indexOf(before):this._order.length;this._order.splice(i,0,{id:spec.id,z});}
  _removeStyleLayer(id){if(this._ml.getLayer(id))this._ml.removeLayer(id);this._order=this._order.filter(o=>o.id!==id);}
  // Clickable shapes: events on any of their style layers.
  _interactive(path){const ids=path._layerIds;this._hits.set(path,ids);const ml=this._ml;
    const handlers=[];const add=(type,fn)=>{for(const id of ids){const h=e=>{if(!onMarker(e))fn(e);};ml.on(type,id,h);handlers.push([type,id,h]);}};
    // A drag that starts on a shape moves the map; its end is never a click on the shape.
    add('click',e=>{if(this._dismiss||e._rc||Date.now()-(this._dragEnd||0)<300||Date.now()<(this._quietUntil||0))return;e._rc=true;this._clicked=e;if(path.options.className!=='leg-hit'){this._quiet=Date.now();ml.getCanvas().style.cursor='';}path.fire('click',{latlng:fromLngLat(e.lngLat),features:e.features,originalEvent:e.originalEvent});});
    add('mousedown',e=>path.fire('mousedown',{latlng:fromLngLat(e.lngLat),originalEvent:e.originalEvent}));
    // A right-click (or a touch long-press) on a shape that has its own menu: the shape's, not the map's.
    add('contextmenu',e=>{if(!path._ev?.contextmenu?.length||e._rcMenu)return;e._rcMenu=true;e.originalEvent?.preventDefault?.();path.fire('contextmenu',{latlng:fromLngLat(e.lngLat),features:e.features,originalEvent:e.originalEvent});});
    // Over a route or hike you can open: the route cursor. Over a line you can drag to bend: the hand.
    // Read from what is under the pointer on each move (not enter/leave, which never fire when a click redraws the
    // shape). After a click the cursor stays the map's own until the pointer leaves the route (which is redrawn when it opens, so
    // the first moments after the click are ignored).
    if(!this._dragCursor){this._dragCursor=true;const canvas=ml.getCanvas();let queued=false;
      ml.on('dragstart',()=>{canvas.style.cursor='';});ml.on('dragend',()=>{this._dragEnd=Date.now();});
      ml.on('mousemove',e=>{if(queued)return;queued=true;requestAnimationFrame(()=>{queued=false;if(ml.isMoving())return;
        const ids=[...this._hits.values()].flat().filter(id=>ml.getLayer(id)),hit=ids.length?ml.queryRenderedFeatures(e.point,{layers:ids})[0]:null;
        const over=hit&&[...this._hits].find(([,v])=>v.includes(hit.layer.id))?.[0];if(!over&&Date.now()-(this._quiet||0)>300)this._quiet=0;
        canvas.style.cursor=!over||this._quiet?'':over.options.className==='leg-hit'?'grab':'var(--route-cursor)';});});
      ml.on('mouseout',()=>{canvas.style.cursor='';this._quiet=0;});}
    path._handlers=handlers;}
  _uninteractive(path){for(const [t,id,fn] of path._handlers||[])this._ml.off(t,id,fn);path._handlers=[];this._hits.delete(path);}
  // As in Leaflet, a click on a shape is also a map click unless the shape sets bubblingMouseEvents:false.
  // `type`: only shapes listening for that event (a right-click elsewhere on the map keeps the map's own menu).
  _consumed(e,type){const ids=[...this._hits.entries()].filter(([p])=>type?p._ev?.[type]?.length:p.options.bubblingMouseEvents===false).flatMap(([,v])=>v).filter(id=>this._ml.getLayer(id));return ids.length>0&&this._ml.queryRenderedFeatures(e.point,{layers:ids}).length>0;}
  /** The drawing order just above a vector basemap's ground (its first `ground` layers) and below the rest of it. */
  get groundZ(){return PANES.basemap+.25;}
  createPane(name){return this._panes[name]??={style:{zIndex:'',pointerEvents:''}};}
  getPane(name){return this._panes[name]||(PANES[name]?{style:{zIndex:String(PANES[name])}}:undefined);}
  getContainer(){return this._container;}
  getCenter(){return fromLngLat(this._ml.getCenter());}
  getZoom(){return Math.round((this._ml.getZoom()+1)*1000)/1000;}
  getMinZoom(){return this._ml.getMinZoom()+1;}getMaxZoom(){return this._ml.getMaxZoom()+1;}
  getBounds(){const b=this._ml.getBounds();return new LatLngBounds([[b.getSouth(),b.getWest()],[b.getNorth(),b.getEast()]]);}
  getSize(){const c=this._ml.getCanvas();return new Point(c.clientWidth,c.clientHeight);}
  setView(center,zoom,opts={}){const c=ll2(center),z=zoom===undefined?this._ml.getZoom():Math.max(0,zoom-1);
    if(opts.animate)this._ml.easeTo({center:c,zoom:z,duration:opts.duration?opts.duration*1000:400});else this._ml.jumpTo({center:c,zoom:z});return this;}
  setZoom(z,opts){return this.setView(this.getCenter(),z,opts);}
  panTo(center,opts={}){if(opts.animate===false)this._ml.jumpTo({center:ll2(center)});else this._ml.easeTo({center:ll2(center),duration:(opts.duration??.25)*1000});return this;}
  panBy(p,opts={}){this._ml.panBy([p[0]??p.x,p[1]??p.y],{duration:opts.animate===false?0:250});return this;}
  flyTo(center,zoom){this._ml.flyTo({center:ll2(center),zoom:zoom===undefined?undefined:zoom-1});return this;}
  fitBounds(bounds,opts={}){const b=latLngBounds(bounds);if(!b.isValid())return this;const pad=opts.padding||[0,0],tl=opts.paddingTopLeft||pad,br=opts.paddingBottomRight||pad;
    this._ml.fitBounds(b.toArray(),{padding:{top:tl[1],left:tl[0],bottom:br[1],right:br[0]},maxZoom:opts.maxZoom!==undefined?opts.maxZoom-1:undefined,duration:opts.animate?400:0});return this;}
  zoomIn(d=1){this._ml.zoomTo(this._ml.getZoom()+d,{duration:250});return this;}
  zoomOut(d=1){this._ml.zoomTo(this._ml.getZoom()-d,{duration:250});return this;}
  invalidateSize(){const c=this._container,canvas=this._ml.getCanvas();if(c.clientWidth&&c.clientHeight&&(c.clientWidth!==parseFloat(canvas.style.width)||c.clientHeight!==parseFloat(canvas.style.height)))this._ml.resize({rcResize:true});return this;}
  distance(a,b){return distance(a,b);}
  latLngToContainerPoint(p){const v=this._ml.project(ll2(p));return new Point(v.x,v.y);}
  containerPointToLatLng(p){p=point(p);return fromLngLat(this._ml.unproject([p.x,p.y]));}
  mouseEventToContainerPoint(e){const r=this._container.getBoundingClientRect();return new Point(e.clientX-r.left,e.clientY-r.top);}
  mouseEventToLatLng(e){return this.containerPointToLatLng(this.mouseEventToContainerPoint(e));}
  // World pixel coordinates at a zoom (Leaflet's project/unproject, 256 px tiles).
  project(p,zoom=this.getZoom()){p=latLng(p);const s=256*2**zoom,x=(p.lng+180)/360*s,y=(1-Math.asinh(Math.tan(rad(p.lat)))/Math.PI)/2*s;return new Point(x,y);}
  unproject(pt,zoom=this.getZoom()){pt=point(pt);const s=256*2**zoom,lng=pt.x/s*360-180,lat=Math.atan(Math.sinh(Math.PI*(1-2*pt.y/s)))*180/Math.PI;return new LatLng(lat,lng);}
  openPopup(p,at){if(!(p instanceof Popup))p=new Popup().setContent(p).setLatLng(at);this.closePopup();this._popup=p;p._open(this);return this;}
  closePopup(p){const cur=this._popup;if(cur&&(!p||p===cur)){this._popup=null;cur._close();}return this;}
  whenReady(fn){this._ready.then(()=>fn.call(this));return this;}
  getMaplibre(){return this._ml;}
  remove(){this._ml.remove();}}

// Scale bar.
class Scale{constructor(o={}){this.o=o;}addTo(map){this._c=new gl.ScaleControl({unit:this.o.metric===false||this.o.imperial?'imperial':'metric',maxWidth:110});map._ml.addControl(this._c,'bottom-left');this._map=map;return this;}remove(){this._map?._ml.removeControl(this._c);return this;}}

const L={
  version:'maplibre-adapter',point,Point,onMarker,map:(id,o)=>new LMap(id,o),Map:LMap,
  latLng,latLngBounds,LatLng,LatLngBounds,
  layerGroup:(l,o)=>new LayerGroup(l,o),featureGroup:(l,o)=>new FeatureGroup(l,o),LayerGroup,FeatureGroup,
  polyline:(l,o)=>new Polyline(l,o),polygon:(l,o)=>new Polygon(l,o),circle:(c,o)=>new Circle(c,o),circleMarker:(c,o)=>new CircleMarker(c,o),
  geoJSON:(d,o)=>new GeoJSON(d,o),tileLayer:Object.assign((u,o)=>new TileLayer(u,o),{wms}),imageOverlay:(u,b,o)=>new ImageOverlay(u,b,o),styleLayers:(build,options)=>new StyleLayers(build,options),
  marker:(p,o)=>new Marker(p,o),divIcon:o=>new DivIcon(o),popup:o=>new Popup(o),
  TileLayer,GridLayer,Marker,Polyline,Polygon,Path,Popup,Layer,
  control:{scale:o=>new Scale(o)},
  DomUtil:{create:(tag,cls,parent)=>{const e=document.createElement(tag);if(cls)e.className=cls;parent?.append(e);return e;}},
  DomEvent:{stop:e=>{const ev=e?.originalEvent||e;ev?.stopPropagation?.();ev?.preventDefault?.();},stopPropagation:e=>{(e?.originalEvent||e)?.stopPropagation?.();},preventDefault:e=>{(e?.originalEvent||e)?.preventDefault?.();},disableClickPropagation:el=>{for(const t of ['click','mousedown','touchstart','dblclick','pointerdown'])el.addEventListener(t,ev=>ev.stopPropagation());}},
  Browser:{retina:devicePixelRatio>1,mobile:matchMedia('(pointer: coarse)').matches},
  gl,
};
window.L=L;
export default L;
