// Named places (a café, a shop, a museum) right where an outing was headed, from OpenStreetMap, so a walk to the
// sandwich shop can be called "Walk to <its name>". Only a ~130 m square around that one point is requested (from
// OVERPASS_URL when configured, else the public OpenStreetMap API), and answers are cached for 30 days.
import {XMLParser} from 'fast-xml-parser';
import {distance} from './geo.mjs';

// Places people walk to. Broad shop/amenity kinds; parks, car parks and toilets are not destinations.
const AMENITIES=new Set(['cafe','restaurant','fast_food','bar','pub','biergarten','ice_cream','food_court','library','pharmacy','cinema','theatre','marketplace','post_office','community_centre','arts_centre','bank','nightclub']);
const TOURISM=new Set(['museum','attraction','gallery','zoo','aquarium','theme_park']);
export const placeKind=tags=>!tags?.name?null:tags.shop?'shop':AMENITIES.has(tags.amenity)?tags.amenity:TOURISM.has(tags.tourism)?tags.tourism:tags.craft==='brewery'?'brewery':null;

/** Named places in OSM XML (nodes, and ways at the centre of their nodes). */
export function placesFromXML(text){
  const osm=new XMLParser({ignoreAttributes:false,attributeNamePrefix:'',isArray:n=>['node','way','nd','tag'].includes(n)}).parse(text)?.osm;if(!osm)return [];
  const tags=o=>Object.fromEntries((o.tag||[]).map(t=>[String(t.k),String(t.v)]));
  const at=new Map((osm.node||[]).map(n=>[String(n.id),{lat:Number(n.lat),lng:Number(n.lon)}]));
  const out=[];
  for(const n of osm.node||[]){const t=tags(n),kind=placeKind(t);if(kind)out.push({name:t.name,kind,lat:Number(n.lat),lng:Number(n.lon)});}
  for(const w of osm.way||[]){const t=tags(w),kind=placeKind(t);if(!kind)continue;const pts=(w.nd||[]).map(r=>at.get(String(r.ref))).filter(Boolean);if(!pts.length)continue;
    out.push({name:t.name,kind,lat:pts.reduce((s,p)=>s+p.lat,0)/pts.length,lng:pts.reduce((s,p)=>s+p.lng,0)/pts.length});}
  return out;
}
const fromOverpass=json=>(json.elements||[]).map(e=>{const kind=placeKind(e.tags);const c=e.center||e;return kind&&Number.isFinite(c.lat)?{name:e.tags.name,kind,lat:c.lat,lng:c.lon}:null;}).filter(Boolean);

export class Places {
  constructor(db){this.db=db;this.pending=new Map();db.exec('CREATE TABLE IF NOT EXISTS places (key TEXT PRIMARY KEY, body TEXT NOT NULL, fetched INTEGER NOT NULL)');}
  /** The nearest named place within `radius` metres of a point, or null. */
  async near(point,radius=50){
    const list=await this.around(point);
    return list.map(p=>({...p,m:distance([point,p])})).filter(p=>p.m<=radius).sort((a,b)=>a.m-b.m)[0]||null;
  }
  async around({lat,lng}){
    // Cached per ~50 m cell: nearby stops share one download.
    const key=`${(Math.round(lat*2000)/2000).toFixed(4)},${(Math.round(lng*2000)/2000).toFixed(4)}`;
    const cached=this.db.prepare('SELECT * FROM places WHERE key=?').get(key);
    if(cached&&Date.now()-cached.fetched<30*86400000)return JSON.parse(cached.body);
    if(process.env.PLACES_FIXTURE)return JSON.parse(process.env.PLACES_FIXTURE);
    // One download per cell, and a few at a time: a place name is a nicety, never worth a queue of requests.
    if(this.pending.has(key))return this.pending.get(key);
    if(this.pending.size>=4)return cached?JSON.parse(cached.body):[];
    const job=this.fetchAround(lat,lng,key,cached).finally(()=>this.pending.delete(key));this.pending.set(key,job);return job;
  }
  async fetchAround(lat,lng,key,cached){
    const d=.0006,south=lat-d,north=lat+d,west=lng-d*1.3,east=lng+d*1.3,overpass=process.env.OVERPASS_URL;
    try{
      const r=await fetch(overpass||`https://api.openstreetmap.org/api/0.6/map?bbox=${west},${south},${east},${north}`,{...(overpass?{method:'POST',body:new URLSearchParams({data:`[out:json][timeout:10];nwr[name](${south},${west},${north},${east});out center tags;`})}:{}),
        signal:AbortSignal.timeout(12000),headers:{'User-Agent':'RouteCrafter/0.2 personal hiking planner (single-user cached map downloads)'}});
      if(!r.ok)return cached?JSON.parse(cached.body):[];
      const list=overpass?fromOverpass(await r.json()):placesFromXML(await r.text());
      this.db.prepare('INSERT INTO places VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body,fetched=excluded.fetched').run(key,JSON.stringify(list),Date.now());
      this.db.exec('DELETE FROM places WHERE fetched<(SELECT fetched FROM places ORDER BY fetched DESC LIMIT 1 OFFSET 999)');
      return list;
    }catch{return cached?JSON.parse(cached.body):[];}
  }
}
