// Named lakes (and ponds and reservoirs) for search, read from the vector basemap's own tiles (cluster/basemap, Protomaps):
// its label points (pois layer, kind 'water'). Zoom 13 holds the small alpine lakes the lower zooms thin out; zoom 12 is
// read too, as a label placed near a tile edge can land in only one of the two. Nothing leaves the server.
import {gunzipSync} from 'node:zlib';
import {VectorTile} from '@mapbox/vector-tile';
import {PbfReader} from 'pbf';
import {distance} from './geo.mjs';

const MAX_TILES=64,RADIUS=.15;// degrees around a point when no area is given (~15 km)
export const tileXY=(lat,lng,z)=>{const n=2**z,r=lat*Math.PI/180;
  return [Math.max(0,Math.min(n-1,Math.floor((lng+180)/360*n))),Math.max(0,Math.min(n-1,Math.floor((1-Math.log(Math.tan(r)+1/Math.cos(r))/Math.PI)/2*n)))];};
const lngOf=(x,z)=>x/2**z*360-180,latOf=(y,z)=>{const n=Math.PI-2*Math.PI*y/2**z;return 180/Math.PI*Math.atan(Math.sinh(n));};

/** The checked request: an area (s,w,n,e) or a point (lat,lng), and an optional name filter q. */
export function lakesQuery(params){
  const num=k=>params.get(k)==null||params.get(k)===''?null:Number(params.get(k));
  const q=String(params.get('q')??'').trim().slice(0,100);
  const [s,w,n,e,lat,lng]=['s','w','n','e','lat','lng'].map(num);
  const bad=()=>Object.assign(Error('Give a point or an area.'),{status:400});
  let box;
  if([s,w,n,e].every(Number.isFinite)){if(!(s<n&&w<e)||s<-85||n>85||w<-180||e>180)throw bad();box={s,w,n,e};}
  else if(Number.isFinite(lat)&&Number.isFinite(lng)&&Math.abs(lat)<=85&&Math.abs(lng)<=180)box={s:lat-RADIUS,n:lat+RADIUS,w:lng-RADIUS/Math.cos(lat*Math.PI/180),e:lng+RADIUS/Math.cos(lat*Math.PI/180)};
  else throw bad();
  return {q,box};
}

// Open water, and the dry lakes of the desert (Silurian Lake is 'mud'), marshes and basins when their name says lake.
const DRY=new Set(['mud','wetland','basin','salt_pond','reservoir','lake','pond']),LAKE_WORD=/\b(lakes?|ponds?|reservoirs?|tarns?|lagoons?)\b/i;
export const isLake=p=>typeof p?.name==='string'&&!!p.name.trim()&&(p.kind==='water'||(DRY.has(p.kind)&&LAKE_WORD.test(p.name)));
/** Lake label points in one decoded tile: [{name,lat,lng}]. */
export function lakesInTile(buf,z,x,y){
  const layer=new VectorTile(new PbfReader(buf)).layers.pois;if(!layer)return [];
  const out=[],ext=layer.extent||4096;
  for(let i=0;i<layer.length;i++){const f=layer.feature(i),p=f.properties;
    if(!isLake(p)||f.type!==1)continue;
    const pt=f.loadGeometry()[0]?.[0];if(!pt)continue;
    out.push({name:p.name.trim().slice(0,200),lat:latOf(y+pt.y/ext,z),lng:lngOf(x+pt.x/ext,z)});}
  return out;
}

/** The tiles at zoom z covering a box, or null when there are more than `max`. */
export function boxTiles({s,w,n,e},z,max=MAX_TILES){
  const [x0,y0]=tileXY(n,w,z),[x1,y1]=tileXY(s,e,z);
  if((x1-x0+1)*(y1-y0+1)>max)return null;
  const out=[];for(let x=x0;x<=x1;x++)for(let y=y0;y<=y1;y++)out.push([x,y]);return out;
}

export class Lakes{
  constructor(fetchTile,{max=512}={}){this.fetchTile=fetchTile;this.cache=new Map();this.max=max;}
  tile(z,x,y){const key=`${z}/${x}/${y}`;let hit=this.cache.get(key);
    if(!hit){hit=this.fetchTile(z,x,y).then(r=>{if(r.status===204||r.status===404||!r.body?.length)return [];if(r.status!==200)throw Error('Basemap tile '+r.status);
        return lakesInTile(r.encoding==='gzip'||r.body[0]===0x1f?gunzipSync(r.body):r.body,z,x,y);});
      hit.catch(()=>{if(this.cache.get(key)===hit)this.cache.delete(key);});
      this.cache.set(key,hit);if(this.cache.size>this.max)this.cache.delete(this.cache.keys().next().value);}
    return hit;}
  /** Named lakes in a box, one per name within 1 km. A box too big for zoom 13 is read at 12, then 11. */
  async within(box){
    let tiles=null,z=13;for(;z>=11&&!(tiles=boxTiles(box,z));z--);
    if(!tiles)throw Object.assign(Error('That area is too large.'),{status:413});
    const jobs=[...tiles.map(([x,y])=>[z,x,y]),...(z===13?boxTiles(box,12).map(([x,y])=>[12,x,y]):[])],found=[];
    for(let i=0;i<jobs.length;i+=8)for(const list of await Promise.all(jobs.slice(i,i+8).map(([a,b,c])=>this.tile(a,b,c).catch(()=>[]))))found.push(...list);
    const out=[];
    for(const l of found){if(l.lat<box.s||l.lat>box.n||l.lng<box.w||l.lng>box.e)continue;
      if(out.some(o=>o.name===l.name&&distance([o,l])<1000))continue;out.push(l);}
    return out;
  }
}
