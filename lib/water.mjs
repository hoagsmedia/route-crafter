// Open water (oceans, lakes, reservoirs) from the vector basemap's own tiles (cluster/basemap, Protomaps): straight
// route legs may not cross it. Rivers and canals are left out: a straight leg over a stream is a ford, and snapped
// trails cross water on bridges (only straight pieces are checked). 2026-11-21: "Prevent users from hiking into
// oceans and lakes."
import {gunzipSync} from 'node:zlib';
import {VectorTile} from '@mapbox/vector-tile';
import {PbfReader} from 'pbf';
import {distance} from './geo.mjs';

const Z=12,STEP=100;// sample every 100 m (the editor decides how long a stretch over water it refuses)
const RUNNING=/^(river|stream|canal|ditch|drain|brook)$/;
export const isOpenWater=p=>(p.kind==='ocean'||p.kind==='water'||p.kind==='lake')&&!RUNNING.test(p.kind_detail||'');

function tileOf(lat,lng,z=Z){const n=2**z,r=lat*Math.PI/180;
  const fx=(lng+180)/360*n,fy=(1-Math.log(Math.tan(r)+1/Math.cos(r))/Math.PI)/2*n;
  return {x:Math.floor(fx),y:Math.floor(fy),fx:fx-Math.floor(fx),fy:fy-Math.floor(fy)};}

// The open-water rings of one tile, in tile units (0…extent). Holes (islands) count by even-odd.
function waterRings(buf){
  const tile=new VectorTile(new PbfReader(buf)),layer=tile.layers.water;if(!layer)return {extent:4096,polys:[]};
  const polys=[];for(let i=0;i<layer.length;i++){const f=layer.feature(i);if(f.type!==3||!isOpenWater(f.properties))continue;polys.push(f.loadGeometry().map(r=>r.map(p=>[p.x,p.y])));}
  return {extent:layer.extent||4096,polys};}

function inRing(x,y,ring){let inside=false;for(let i=0,j=ring.length-1;i<ring.length;j=i++){const [xi,yi]=ring[i],[xj,yj]=ring[j];
  if((yi>y)!==(yj>y)&&x<(xj-xi)*(y-yi)/(yj-yi)+xi)inside=!inside;}return inside;}
const inWater=(t,x,y)=>t.polys.some(rings=>rings.reduce((c,r)=>c^inRing(x,y,r),false));

// Shorelines at z12 are simplified and OSM's coastline is the high-water line: a point counts as in the water only
// when it and four points SHORE metres around it all are.
const SHORE=40,MAX_TILES=48;
const around=(p,m)=>{const dLat=m/111320,dLng=m/(111320*Math.cos(p.lat*Math.PI/180));return [p,{lat:p.lat+dLat,lng:p.lng},{lat:p.lat-dLat,lng:p.lng},{lat:p.lat,lng:p.lng+dLng},{lat:p.lat,lng:p.lng-dLng}];};

// fetchTile(z,x,y) → {status,body,encoding} (server.mjs basemapTile). A missing tile (204, outside the extract) is unknown,
// never water; any other failure is not remembered (and makes the check unavailable).
export class Water{
  constructor(fetchTile,{max=256}={}){this.fetchTile=fetchTile;this.cache=new Map();this.max=max;}
  tile(x,y){const key=x+'/'+y;let hit=this.cache.get(key);
    if(!hit){hit=this.fetchTile(Z,x,y).then(r=>{if(r.status===204||r.status===404)return null;if(r.status!==200)throw Error('Basemap tile '+r.status);
        return r.body.length?waterRings(r.encoding==='gzip'||r.body[0]===0x1f?gunzipSync(r.body):r.body):null;});
      hit.catch(()=>{if(this.cache.get(key)===hit)this.cache.delete(key);});
      this.cache.set(key,hit);if(this.cache.size>this.max)this.cache.delete(this.cache.keys().next().value);}
    else{this.cache.delete(key);this.cache.set(key,hit);}
    return hit;}
  // Fetch the tiles a set of points needs, a few at a time (they share sockets with the map's own tiles). Refuses work
  // over MAX_TILES tiles.
  async load(points){const keys=[...new Set(points.map(p=>{const t=tileOf(p.lat,p.lng);return t.x+'/'+t.y;}))];
    if(keys.length>MAX_TILES)throw Error('Too many tiles for one water check.');
    for(let i=0;i<keys.length;i+=4)await Promise.all(keys.slice(i,i+4).map(k=>{const [x,y]=k.split('/').map(Number);return this.tile(x,y);}));}
  async wet(p){const t=tileOf(p.lat,p.lng),w=await this.tile(t.x,t.y);return !!w&&inWater(w,t.fx*w.extent,t.fy*w.extent);}
  async deep(p){for(const q of around(p,SHORE))if(!await this.wet(q))return false;return true;}
  // How a line meets open water: the longest stretch over it in a row (metres, sampled every STEP m, a stretch reaching
  // halfway to the dry samples either side) and whether its first and last points are well inside it.
  async check(points){const samples=[];let along=0;
    for(let i=0;i<points.length;i++){const a=points[i],b=points[i+1];samples.push({p:a,at:along});if(!b)break;
      const d=distance([a,b]),n=Math.max(1,Math.ceil(d/STEP));for(let k=1;k<n;k++)samples.push({p:{lat:a.lat+(b.lat-a.lat)*k/n,lng:a.lng+(b.lng-a.lng)*k/n},at:along+d*k/n});along+=d;}
    await this.load([...samples.map(s=>s.p),...around(points[0],SHORE),...around(points.at(-1),SHORE)]);
    const wet=[];for(const s of samples)wet.push(await this.wet(s.p));
    let start=null,run=0;
    for(let i=0;i<samples.length;i++){const s=samples[i];
      if(wet[i]){if(start===null)start=i?(samples[i-1].at+s.at)/2:s.at;continue;}
      if(start!==null){run=Math.max(run,(samples[i-1].at+s.at)/2-start);start=null;}}
    if(start!==null)run=Math.max(run,samples.at(-1).at-start);
    return {run:Math.round(run),start:await this.deep(points[0]),end:await this.deep(points.at(-1))};}
}
