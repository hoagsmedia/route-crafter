// The map's trail layer as vector tiles: every trail once (the trail service's display layer, cluster/trails/display.py:
// OpenStreetMap trails plus the Forest Service trails merged into them, overlaps cleaned up), drawn by MapLibre in the
// 2D map and the 3D view alike. Tiles are cut here from the service's GeoJSON and kept for two days.
import geojsonvt from 'geojson-vt';
import vtpbf from 'vt-pbf';
import {gzip} from 'node:zlib';
import {promisify} from 'node:util';

const compress=promisify(gzip);

const MIN_ZOOM=11,MAX_ZOOM=14,LAYER='trails';
// An empty tile is refreshed sooner: the layer may still be on its way (a region's first build).
const TTL=6*3600e3,EMPTY_TTL=600e3,KEEP_FOR=48*3600e3,PAD=.06;// a little beyond the tile, so lines are not clipped at its edge
const MAX_BACKGROUND=4,RETRY_AFTER=60e3;
let background=0;
const lon=(x,z)=>x/2**z*360-180;
const lat=(y,z)=>{const n=Math.PI-2*Math.PI*y/2**z;return 180/Math.PI*Math.atan(Math.sinh(n));};
export function tileBox(z,x,y){
  const w=lon(x,z),e=lon(x+1,z),n=lat(y,z),s=lat(y+1,z),pw=(e-w)*PAD,ph=(n-s)*PAD;
  return {s:s-ph,w:w-pw,n:n+ph,e:e+pw};
}
// Only what the map styles use, as plain values (MVT properties cannot be objects).
const KEEP=['name','ref','kind','source','rough','closed','tunnel'];
const clean=f=>({type:'Feature',geometry:f.geometry,properties:Object.fromEntries(KEEP.filter(k=>f.properties?.[k]!==undefined&&f.properties[k]!=='').map(k=>[k,f.properties[k]]))});

export class TrailTiles{
  constructor(db,{trails='',fetch:get=globalThis.fetch,now=Date.now}={}){
    this.retryAt=new Map();
    this.trails=/^http:\/\/[0-9a-z.-]+:\d+$/i.test(trails)?trails:'';this.get=get;this.db=db;this.pending=new Map();this.now=now;this.outlineAt=-Infinity;this.outlineTTL=600e3;
    db.exec('CREATE TABLE IF NOT EXISTS trail_tiles (key TEXT PRIMARY KEY, body BLOB NOT NULL, fetched INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS trail_tiles_fetched ON trail_tiles(fetched)');
  }
  sweep(now=this.now()){
    this.db.prepare('DELETE FROM trail_tiles WHERE fetched<?').run(now-KEEP_FOR);
    this.db.exec('PRAGMA incremental_vacuum(1024)');
  }
  // gzipped MVT, or null for an empty tile. Outside the zoom range, or with no trail service: empty.
  async tile(z,x,y){
    if(!this.trails||z<MIN_ZOOM||z>MAX_ZOOM)return null;
    const key=`${z}/${x}/${y}`,row=this.db.prepare('SELECT body,fetched FROM trail_tiles WHERE key=?').get(key);
    const now=this.now(),age=row?now-row.fetched:Infinity,stored=()=>row?.body.length?Buffer.from(row.body):null;
    if(row&&age<(row.body.length?TTL:EMPTY_TTL))return stored();
    // Stale readers share the rebuild with any waiter that crosses the retention boundary.
    const stale=age<KEEP_FOR;
    if(!this.pending.has(key)){
      // Failures expire in insertion order, including keys the map has panned away from.
      for(const [k,until] of this.retryAt){if(until>now)break;this.retryAt.delete(k);}
      if(row&&this.retryAt.has(key))return stored();
      if(stale){
        if(background>=MAX_BACKGROUND)return stored();
        background++;
      }
      const job=this.make(z,x,y).then(body=>{
        this.db.prepare('INSERT INTO trail_tiles VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body,fetched=excluded.fetched').run(key,body||Buffer.alloc(0),this.now());
        return body;
      }).catch(error=>{
        if(!row)throw error;
        this.retryAt.set(key,this.now()+RETRY_AFTER);
        return stored();
      }).finally(()=>{if(stale)background--;this.pending.delete(key);});
      this.pending.set(key,job);
    }
    return stale?stored():this.pending.get(key);
  }
  async make(z,x,y){
    const b=tileBox(z,x,y),r=await this.get(`${this.trails}/trails?s=${b.s}&w=${b.w}&n=${b.n}&e=${b.e}`,{signal:AbortSignal.timeout(20000)});
    if(!r.ok)throw Object.assign(Error(`Trail service answered ${r.status}`),{status:502});
    const v=await r.json();
    if(!Array.isArray(v?.features))throw Object.assign(Error('Trail service answer was not a trail layer'),{status:502});
    if(!v.features.length)return null;
    const index=geojsonvt({type:'FeatureCollection',features:v.features.map(clean)},{maxZoom:z,indexMaxZoom:z,indexMaxPoints:0,tolerance:2,buffer:96});
    const t=index.getTile(z,x,y);
    if(!t||!t.features.length)return null;
    return compress(Buffer.from(vtpbf.fromGeojsonVt({[LAYER]:t},{version:2})));
  }
  // Where the trail service's layer is ready (GeoJSON MultiPolygon): the app draws OpenStreetMap's own trails elsewhere.
  async outline(){
    if(!this.trails||this.now()-this.outlineAt<this.outlineTTL)return this.outlineValue||{type:'MultiPolygon',coordinates:[]};
    if(!this.outlineJob)this.outlineJob=this.refreshOutline().finally(()=>{this.outlineJob=null;});
    return this.outlineValue||this.outlineJob;
  }
  async refreshOutline(){
    try{const r=await this.get(`${this.trails}/outline`,{signal:AbortSignal.timeout(3000)});const v=r.ok?await r.json():null;
      if(v?.type==='MultiPolygon'&&Array.isArray(v.coordinates)){this.outlineAt=this.now();this.outlineTTL=600e3;this.outlineValue=v;return v;}}
    catch{/* keep the last answer */}
    // Back off for a minute on failure, including when there is no coverage yet.
    this.outlineAt=this.now();this.outlineTTL=60e3;
    return this.outlineValue||{type:'MultiPolygon',coordinates:[]};
  }
}
