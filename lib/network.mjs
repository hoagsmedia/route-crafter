import {readFileSync} from 'node:fs';
import {distance} from './geo.mjs';
import {XMLParser} from 'fast-xml-parser';
import {validPoint,walkable} from '../public/routing.js';
import {extractStructures} from './crossings.mjs';
export function fromOSMXML(text){
  const parsed=new XMLParser({ignoreAttributes:false,attributeNamePrefix:'',isArray:name=>['node','way','nd','tag'].includes(name)}).parse(text)?.osm;if(!parsed)throw Error('Invalid OpenStreetMap response.');
  const tags=o=>Object.fromEntries((o.tag||[]).map(t=>[String(t.k),String(t.v)]));
  const all=(parsed.way||[]).map(w=>({type:'way',id:Number(w.id),nodes:w.nd?.map(n=>Number(n.ref))||[],tags:tags(w)})),ways=all.filter(w=>walkable(w.tags));
  const allNodes=(parsed.node||[]).map(n=>({type:'node',id:Number(n.id),lat:Number(n.lat),lon:Number(n.lon),...(n.tag?{tags:tags(n)}:{})}));
  // Bridges, freeways, railways and culverts are kept apart from the routing graph, for crossing detection.
  const structures=extractStructures([...allNodes,...all]);
  const needed=new Set(ways.flatMap(w=>w.nodes));const nodes=allNodes.filter(n=>needed.has(n.id)||Object.keys(n.tags||{}).some(k=>['tourism','natural','amenity'].includes(k)));return {elements:[...nodes,...ways],structures};
}
// An area cached before areas were stored plain carries sidewalk data from back then: strip it (routes add today's).
function plainOf(v){if(v.plain)return v;
  const elements=v.elements.filter(e=>!e.tags?.['rc:detected']&&!(e.type==='node'&&e.id<=-1e12)).map(e=>e.tags?.['sidewalk:source']==='City of San Diego'?(({sidewalk:_s,'sidewalk:source':_c,...tags})=>({...e,tags}))(e.tags):e);
  return {...v,elements,plain:true};}
// Two taps are routed on the trails in a box around them. A trail that swings out of that box between them (round a
// ridge, over a pass to one side) makes them look disconnected there: look again over wider areas (about 3 km, then
// 9 km round) before giving up. `route(margin)` routes once with that margin (undefined: the usual one). Any other
// failure, including a wider area that cannot be downloaded, ends the search with the first answer.
const WIDER_MARGINS=[.03,.08];
const TRAIL_SIDE=.34;// a little under the trail service's 0.35° limit
const disconnected=e=>/disconnected in the walking graph/.test(e?.message||'');
export async function routeWidening(route){
  try{return await route();}catch(first){if(!disconnected(first))throw first;
    for(const margin of WIDER_MARGINS){try{return await route(margin);}catch(e){if(!disconnected(e))break;}}
    throw first;}
}
// Where a car can get closest to a trailhead: the nearest point on a road you may drive (not a path, track or private
// road). Null when the area has none.
const DRIVABLE=new Set(['primary','secondary','tertiary','unclassified','residential','service','living_street','trunk']);
export function nearestRoad(net,p){
  const nodes=new Map();for(const e of net.elements)if(e.type==='node')nodes.set(e.id,e);let best=null;
  for(const w of net.elements){const t=w.tags||{};if(w.type!=='way'||!DRIVABLE.has(t.highway)||['no','private'].includes(t.access)||['no','private'].includes(t.motor_vehicle)||['no','private'].includes(t.motorcar))continue;
    const pts=(w.nodes||[]).map(id=>nodes.get(id)).filter(Boolean).map(n=>({lat:n.lat,lng:n.lon}));
    for(let i=0;i<pts.length;i++){const a=pts[i],b=pts[i+1]||a,k=Math.cos(p.lat*Math.PI/180),dx=(b.lng-a.lng)*k,dy=b.lat-a.lat,l=dx*dx+dy*dy,s=l?Math.max(0,Math.min(1,((p.lng-a.lng)*k*dx+(p.lat-a.lat)*dy)/l)):0,q={lat:a.lat+dy*s,lng:a.lng+(b.lng-a.lng)*s},d=distance([p,q]);
      if(!best||d<best.metres)best={lat:+q.lat.toFixed(6),lng:+q.lng.toFixed(6),metres:Math.round(d),road:t.name||t.ref||''};}}
  return best;
}
export class Networks {
  constructor(db,{trails='',sidewalks=null,detected=null}={}){this.db=db;this.sidewalks=sidewalks;this.detected=detected;this.trails=/^http:\/\/[0-9a-z.-]+:\d+$/i.test(trails)?trails:'';this.pending=new Map();this.memo=new Map();this.marked=new WeakMap();db.exec('CREATE TABLE IF NOT EXISTS networks (key TEXT PRIMARY KEY, body TEXT NOT NULL, fetched INTEGER NOT NULL)');
    // Pruning orders by `fetched`, stored after the multi-megabyte body: the index keeps it from reading every cached area.
    db.exec('CREATE INDEX IF NOT EXISTS networks_fetched ON networks(fetched)');}
  remember(key,value){this.memo.set(key,{value,at:Date.now()});while(this.memo.size>6)this.memo.delete(this.memo.keys().next().value);return value;}
  // Sidewalk data (the City's missing-sidewalk list, AI-detected sidewalks) only serves walking routes. Route editing
  // asks for it; everything else (a hike's suggested name, elevation corrections, filling a recording's gap) gets the
  // plain OpenStreetMap area and does no sidewalk work. Areas are cached plain, so new sidewalk data applies at once.
  async get(points,{sidewalks=false,margin}={}){const net=await this.area(points,margin);return sidewalks?this.withSidewalks(net):net;}
  async withSidewalks(net){if(!net.bounds||!this.sidewalks&&!this.detected)return net;
    this.detected?.current();if(this.sidewalks)await this.sidewalks.current().catch(()=>{});
    // Reused while neither data set changes, so each tap while editing does not redo the marking.
    const stamp=[this.sidewalks?.segments,this.detected?.lines],hit=this.marked.get(net);
    if(hit&&hit.stamp.every((s,i)=>s===stamp[i]))return hit.value;
    // The build itself is shared, so simultaneous taps in one area mark it once and get the same graph.
    const value=(async()=>{let elements=net.elements;
      if(this.sidewalks)elements=await this.sidewalks.mark(elements,net.bounds).catch(()=>elements);
      if(this.detected)try{elements=this.detected.add(elements,net.bounds,net.structures);}catch(e){console.warn('AI-detected sidewalks left out of this area:',e?.message);}
      return elements===net.elements?net:{...net,elements};})();
    this.marked.set(net,{stamp,value});value.catch(()=>{if(this.marked.get(net)?.value===value)this.marked.delete(net);});return value;}
  // The trail service answers areas up to TRAIL_SIDE degrees a side; a larger one (long routes: points up to 60 km
  // apart, with the wider looks of routeWidening) is asked for in tiles and joined (each map element once). Null when
  // any part is not a usable answer, so the whole area falls back as one failed request did.
  async trailArea(south,west,north,east){
    const rows=Math.ceil((north-south)/TRAIL_SIDE-1e-9),cols=Math.ceil((east-west)/TRAIL_SIDE-1e-9);if(rows*cols>16)return null;
    const tiles=[];for(let r=0;r<rows;r++)for(let c=0;c<cols;c++){const s=+(south+(north-south)*r/rows).toFixed(4),n=+(south+(north-south)*(r+1)/rows).toFixed(4),
      w=+(west+(east-west)*c/cols).toFixed(4),e=+(west+(east-west)*(c+1)/cols).toFixed(4);tiles.push([s,w,n,e]);}
    const parts=await Promise.all(tiles.map(async([s,w,n,e])=>{const r=await fetch(`${this.trails}/area?s=${s}&w=${w}&n=${n}&e=${e}`,{signal:AbortSignal.timeout(15000)});
      // An answer that is not a usable area (an error body sent with 200) counts as a failed request.
      if(!r.ok)return null;const v=await r.json();return !v?.remark&&Array.isArray(v?.elements)?v:null;}));
    if(parts.some(p=>!p))return null;if(parts.length===1)return parts[0];
    const seen=new Set(),elements=[];for(const p of parts)for(const e of p.elements){const k=e.type+':'+e.id;if(!seen.has(k)){seen.add(k);elements.push(e);}}
    return {elements};// structures are worked out again from the joined elements
  }
  async area(points,margin=.006){
    if(!Array.isArray(points)||points.length<1||points.length>2||points.some(p=>!validPoint(p)))throw Error('Invalid network coordinates.');
    // Up to 60 km between two points (2026-11-20: tap a hike's start and end and see the way between).
    if(points.length===2&&distance(points)>60000)throw Error('Add a point between: route points can be at most 60 km apart.');
    const south=Math.max(-85,Math.floor((Math.min(...points.map(p=>p.lat))-margin)*50)/50),north=Math.min(85,Math.ceil((Math.max(...points.map(p=>p.lat))+margin)*50)/50);
    const west=Math.max(-180,Math.floor((Math.min(...points.map(p=>p.lng))-margin)*50)/50),east=Math.min(180,Math.ceil((Math.max(...points.map(p=>p.lng))+margin)*50)/50);
    if(east-west>1)throw Error('Route across the date line in smaller segments.');
    const key=[south,west,north,east].join(',');
    // Taps in the same area reuse the parsed network (a city area is several megabytes of JSON).
    const hot=this.memo.get(key);if(hot&&Date.now()-hot.at<3600000){this.memo.delete(key);this.memo.set(key,hot);return hot.value;}
    const cached=this.db.prepare('SELECT * FROM networks WHERE key=?').get(key);
    // Areas cached before crossing detection have no structures yet: download them again (falling back to the cache).
    // With the server trail network an area is re-read after an hour (it answers in milliseconds), so a rebuild from a
    // newer extract shows up right away; the public API is asked at most monthly.
    if(cached&&Date.now()-cached.fetched<(this.trails?3600000:30*86400000)&&cached.body.includes('"structures"')&&cached.body.startsWith('{"plain":true,"nodeTags":true'))return this.remember(key,{...JSON.parse(cached.body),cached:true,fetchedAt:new Date(cached.fetched).toISOString()});
    if(process.env.OSM_FIXTURE){const v=JSON.parse(readFileSync(process.env.OSM_FIXTURE,'utf8'));return {...v,structures:v.structures||extractStructures(v.elements)};}
    if(this.pending.has(key))return this.pending.get(key);
    if(this.pending.size>=2)throw Error('Two map areas are already downloading. Retry after they finish.');
    const task=(async()=>{
      const query=`[out:json][timeout:25];(way[highway~"^(path|footway|track|pedestrian|steps|bridleway|cycleway|living_street|residential|service|unclassified|tertiary|secondary|primary)$"](${key});node[tourism~"^(camp_site|alpine_hut|wilderness_hut|viewpoint|picnic_site)$"](${key});node[natural~"^(peak|spring)$"](${key});node[amenity~"^(drinking_water|shelter|toilets|parking)$"](${key});way[highway~"^(motorway|trunk|motorway_link|trunk_link)$"](${key});way[railway](${key});way[bridge](${key});way[tunnel](${key}););out body;>;out body qt;`;
      try{
        let value,provider;
        // The server trail network (cluster/trails) answers whole regions in milliseconds; outside its coverage, or
        // when the cluster cannot answer, fall back to Overpass or the public OpenStreetMap API.
        if(this.trails){try{const v=await this.trailArea(south,west,north,east);if(v){value=v;provider='Route Crafter server (OpenStreetMap extract, refreshed daily)';}}catch{/* fall back below */}}
        if(!value){
          const overpass=process.env.OVERPASS_URL;
          if(!overpass&&(east-west)*(north-south)>.025)throw Error('This download covers too large an area. Add closer anchors, or configure a self-hosted OVERPASS_URL for long routes.');
          const response=await fetch(overpass||`https://api.openstreetmap.org/api/0.6/map?bbox=${west},${south},${east},${north}`,{...(overpass?{method:'POST',body:new URLSearchParams({data:query})}:{}),signal:AbortSignal.timeout(35000),headers:{'User-Agent':'RouteCrafter/0.2 personal hiking planner (single-user cached map downloads)'}});
          // The public API refuses areas with more than 50,000 map nodes (any city block full of buildings) with a 400.
          if(response.status===400&&!overpass)throw Error('This area has too much map data to download from OpenStreetMap at once. Tap closer to the last point, or switch to Straight line for this segment.');
          if(!response.ok)throw Error('Map data service is busy. Retry in a minute.');
          const text=await response.text();if(text.length>48000000)throw Error('Map area too large. Add closer route points.');
          value=overpass?JSON.parse(text):fromOSMXML(text);provider=overpass?'Configured Overpass server':'OpenStreetMap map API (cached small-area download)';}
        if(value.remark||!Array.isArray(value.elements))throw Error('Map data query could not finish. Try a smaller area.');
        const structures=value.structures||extractStructures(value.elements);let elements=value.structures?value.elements:value.elements.filter(e=>e.type!=='way'||walkable(e.tags));
        // plain:true marks an area cached without sidewalk data (withSidewalks adds it when a route needs it).
        // nodeTags: way nodes carry their tags (gates closed to walkers); areas cached before that are downloaded again.
        // The trail service adds US Forest Service trails missing from OpenStreetMap (cluster/trails/conflate.py): credit both.
        const usfs=elements.some(e=>e.type==='way'&&(e.tags?.source==='USFS National Forest System Trails'||e.tags?.['usfs:trail_cn']));
        if(usfs)provider+=', with US Forest Service trails';
        const result={plain:true,nodeTags:true,elements,structures,bounds:{south,west,north,east},fetchedAt:new Date().toISOString(),provider,attribution:'© OpenStreetMap contributors (ODbL)'+(usfs?'; US Forest Service National Forest System Trails (public domain)':'')};
        this.db.prepare('INSERT INTO networks VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body,fetched=excluded.fetched').run(key,JSON.stringify(result),Date.now());
        this.db.exec('DELETE FROM networks WHERE fetched<(SELECT fetched FROM networks ORDER BY fetched DESC LIMIT 1 OFFSET 99)');return this.remember(key,result);
      }catch(error){if(cached)return {...plainOf(JSON.parse(cached.body)),stale:true,fetchedAt:new Date(cached.fetched).toISOString()};throw Error(error.name==='TimeoutError'?'Map data download timed out. Retry; saved routes are unchanged.':error instanceof TypeError||error instanceof SyntaxError?'Map data service could not be reached. Retry in a minute; saved routes are unchanged.':error.message);}
    })().finally(()=>this.pending.delete(key));this.pending.set(key,task);return task;
  }
}
