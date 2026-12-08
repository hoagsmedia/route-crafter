import {distance} from './geo.js';
export const validPoint = p => !!p && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat)<=85 && Math.abs(p.lng)<=180;
const allowed=new Set(['path','footway','track','pedestrian','steps','bridleway','cycleway','living_street','residential','service','unclassified','tertiary','secondary','primary']);
export function walkable(tags={}) {
  if(!allowed.has(tags.highway)||['no','private','use_sidepath'].includes(tags.foot)||tags.area==='yes'||tags.construction||tags.proposed)return false;
  if(['no','private','customers','permit'].includes(tags.access)&&!['yes','designated','permissive'].includes(tags.foot))return false;
  if(!footWays(tags).some(Boolean))return false;// closed in both directions
  return true;
}
class Heap {
  items=[];
  push(value){let i=this.items.length;this.items.push(value);while(i){const p=(i-1)>>1;if(this.items[p].score<=value.score)break;this.items[i]=this.items[p];i=p;}this.items[i]=value;}
  pop(){const first=this.items[0],last=this.items.pop();if(this.items.length){let i=0;while(i*2+1<this.items.length){let c=i*2+1;if(c+1<this.items.length&&this.items[c+1].score<this.items[c].score)c++;if(this.items[c].score>=last.score)break;this.items[i]=this.items[c];i=c;}this.items[i]=last;}return first;}
}
function project(p,a,b){const scale=Math.cos(p.lat*Math.PI/180),dx=(b.lng-a.lng)*scale,dy=b.lat-a.lat;const t=Math.max(0,Math.min(1,((p.lng-a.lng)*scale*dx+(p.lat-a.lat)*dy)/(dx*dx+dy*dy||1)));return {lat:a.lat+(b.lat-a.lat)*t,lng:a.lng+(b.lng-a.lng)*t,t};}
const GENERIC=/^(path|footway|track|pedestrian|steps|bridleway|cycleway|living_street|residential|service|unclassified|tertiary|secondary|primary|trunk|motorway)$/;
// How much a metre of this way costs a walker. Paths and sidewalks (footway=sidewalk) cost 1; roads cost more, less when
// the road has a sidewalk drawn on it, and much more when its sidewalk is mapped as its own way beside it, so the route
// takes that sidewalk instead of the road's centre line.
export function walkCost(tags={}){// AI-detected sidewalks (lib/detected.mjs): a small preference over a street (1.3), not a confident path (1).
  if(tags['rc:detected']==='yes')return 1.15;
  const h=tags.highway,road=['primary','secondary'].includes(h)?2:['residential','service','tertiary','unclassified'].includes(h)?1.3:h==='living_street'?1:0;
  if(!road)return 1;// paths, and a living street (walkers share it) unless its sidewalk tags say otherwise below
  const sides=[tags.sidewalk,tags['sidewalk:both'],tags['sidewalk:left'],tags['sidewalk:right']].filter(Boolean);
  // A sidewalk drawn on the road counts first: one side mapped separately does not make the other side unusable.
  if(sides.some(v=>['both','left','right','yes'].includes(v)))return 1+(road-1)*.5;
  if(sides.includes('separate'))return road*2.5;
  if(sides.length&&sides.every(v=>v==='no'||v==='none'))return road+.3;
  return road;}
// A walker may pass this node (a gate or barrier tagged foot=no or private access blocks it).
export const nodeOpen=(tags={})=>!['no','private'].includes(tags.foot)&&!(['no','private'].includes(tags.access)&&!['yes','designated','permissive'].includes(tags.foot));
// Which way a walker may travel a way: 1 forward only, -1 backward only, 0 both.
// Each direction on its own: oneway:foot and foot:forward / foot:backward may each close one.
const closed=v=>v==='no'||v==='private';
function footWays(tags={}){return [!(tags['oneway:foot']==='-1'||closed(tags['foot:forward'])),!(tags['oneway:foot']==='yes'||closed(tags['foot:backward']))];}
export const footDirection=(tags={})=>{const [forward,backward]=footWays(tags);return forward&&!backward?1:backward&&!forward?-1:0;};
// Unmaintained or rough: OpenStreetMap marks the path informal, hard to see (trail_visibility bad, horrible, none), or
// harder than mountain hiking (sac_scale demanding_mountain_hiking and up: scrambles, cross-country routes). The route
// avoids them where a maintained way exists (they cost more), and shows where it still uses them (`rough` ranges).
const ROUGH_SAC={demanding_mountain_hiking:2,alpine_hiking:3,demanding_alpine_hiking:3,difficult_alpine_hiking:4};
export function roughness(tags={}){return Math.max(ROUGH_SAC[tags.sac_scale]||1,['bad','horrible','no'].includes(tags.trail_visibility)?2:1,tags.informal==='yes'||tags.abandoned==='yes'||tags.disused==='yes'?1.5:1);}
const graphs=new WeakMap();
function buildGraph(osm){
  const nodes=new Map();
  for(const n of osm.elements)if(n.type==='node'&&validPoint({lat:n.lat,lng:n.lon})&&nodeOpen(n.tags))nodes.set(n.id,{lat:n.lat,lng:n.lon});
  const edges=[],adj=new Map();
  const add=(a,b,weight,name,rough=false)=>{if(!adj.has(a))adj.set(a,[]);adj.get(a).push({to:b,weight,name,rough});};
  for(const way of osm.elements){if(way.type!=='way'||!walkable(way.tags))continue;const rough=roughness(way.tags),factor=walkCost(way.tags)*rough;
    const direction=footDirection(way.tags);
    for(let i=1;i<(way.nodes||[]).length;i++){const a=way.nodes[i-1],b=way.nodes[i];if(!nodes.has(a)||!nodes.has(b))continue;const length=distance([nodes.get(a),nodes.get(b)]);if(!length)continue;edges.push({a,b,length,factor,direction,name:way.tags.name||way.tags.highway,rough:rough>1});if(direction!==-1)add(a,b,length*factor,way.tags.name,rough>1);if(direction!==1)add(b,a,length*factor,way.tags.name,rough>1);}
  }
  if(!edges.length)throw Error('No walkable paths in this map area. Tap closer to a mapped trail, or use Straight line.');
  return {nodes,edges,adj};
}
export function routeOnGraph(osm,start,end,{maxSnap=200,reuse=false}={}) {
  if(!validPoint(start)||!validPoint(end))throw Error('Invalid route endpoints.');
  // Only opt in for server-owned area snapshots. Callers editing an OSM object in place get a fresh graph.
  const graph=(reuse&&graphs.get(osm))||buildGraph(osm);
  if(reuse)graphs.set(osm,graph);
  const {nodes,edges,adj}=graph;
  const joins=new Map();
  const add=(a,to,weight,name,rough)=>{if(!joins.has(a))joins.set(a,[]);joins.get(a).push({to,weight,name,rough});};
  const snap=p=>{let best;for(const edge of edges){const q=project(p,nodes.get(edge.a),nodes.get(edge.b)),d=distance([p,q]);if(!best||d<best.offset)best={...q,edge,offset:d};}if(best.offset>maxSnap)throw Error(`No walkable path within ${maxSnap} m. Move the point closer to a trail or use Straight line.`);return best;};
  const s=snap(start),t=snap(end);
  const point=id=>id==='start'?s:id==='end'?t:nodes.get(id);
  if(s.edge.direction!==1)add('start',s.edge.a,s.t*s.edge.length*s.edge.factor,s.edge.name,s.edge.rough);
  if(s.edge.direction!==-1)add('start',s.edge.b,(1-s.t)*s.edge.length*s.edge.factor,s.edge.name,s.edge.rough);
  if(t.edge.direction!==-1)add(t.edge.a,'end',t.t*t.edge.length*t.edge.factor,t.edge.name,t.edge.rough);
  if(t.edge.direction!==1)add(t.edge.b,'end',(1-t.t)*t.edge.length*t.edge.factor,t.edge.name,t.edge.rough);
  // A point at a node (under half a metre from it) is that node: it may leave or arrive by any way there, whichever
  // way the one-way edge it snapped to runs.
  const AT=.5;
  if(s.edge.direction===1&&s.t*s.edge.length<AT)add('start',s.edge.a,0,s.edge.name,s.edge.rough);
  if(s.edge.direction===-1&&(1-s.t)*s.edge.length<AT)add('start',s.edge.b,0,s.edge.name,s.edge.rough);
  if(t.edge.direction===-1&&t.t*t.edge.length<AT)add(t.edge.a,'end',0,t.edge.name,t.edge.rough);
  if(t.edge.direction===1&&(1-t.t)*t.edge.length<AT)add(t.edge.b,'end',0,t.edge.name,t.edge.rough);
  if(s.edge===t.edge&&((s.t<=t.t&&s.edge.direction!==-1)||(s.t>=t.t&&s.edge.direction!==1)))add('start','end',Math.abs(t.t-s.t)*s.edge.length*s.edge.factor,s.edge.name,s.edge.rough);
  const heap=new Heap(),cost=new Map([['start',0]]),prev=new Map(),via=new Map(),roughTo=new Map();heap.push({id:'start',score:0,g:0});let found=false;
  while(heap.items.length){const current=heap.pop();if(current.g!==cost.get(current.id))continue;if(current.id==='end'){found=true;break;}const base=adj.get(current.id)||[],extra=joins.get(current.id);for(const edge of extra?base.concat(extra):base){const g=current.g+edge.weight;if(g<(cost.get(edge.to)??Infinity)){cost.set(edge.to,g);prev.set(edge.to,current.id);via.set(edge.to,edge.name);roughTo.set(edge.to,edge.rough);heap.push({id:edge.to,g,score:g+distance([point(edge.to),t])});}}}
  if(!found)throw Error('These paths are disconnected in the walking graph. Try intermediate points or Straight line to cross a known gap.');
  const ids=['end'];while(ids[0]!=='start')ids.unshift(prev.get(ids[0]));
  // Each kept point remembers whether the step into it was rough (a zero-length step adds nothing).
  const points=[],stepRough=[];ids.forEach((id,i)=>{const p={lat:point(id).lat,lng:point(id).lng},r=!!i&&!!roughTo.get(id);if(i&&distance([p,points.at(-1)])<=.01)return;points.push(p);stepRough.push(r);});
  if(points.length<2)points.push({...points[0]});
  // The named trails the route follows, in order, with metres on each (unnamed paths and plain road types are left out).
  const trails=[];for(let i=1;i<ids.length;i++){const name=via.get(ids[i]);if(!name||GENERIC.test(name))continue;const m=distance([point(ids[i-1]),point(ids[i])]),t=trails.find(x=>x.name===name);if(t)t.m+=m;else trails.push({name,m});}
  trails.forEach(t=>{t.m=Math.round(t.m);});
  // Rough stretches as [from,to] point index ranges (like a leg's offTrail).
  const rough=[];for(let i=1;i<points.length;i++)if(stepRough[i]){const last=rough.at(-1);if(last&&last[1]===i-1)last[1]=i;else rough.push([i-1,i]);}
  return {points,distance:distance(points),...(rough.length?{rough}:{}),trails:trails.filter(t=>t.m>0),peaks:peaksAlong(osm,points),snapped:[{lat:s.lat,lng:s.lng,offset:s.offset},{lat:t.lat,lng:t.lng,offset:t.offset}],attribution:'© OpenStreetMap contributors (ODbL)',engine:'Route Crafter walking graph'};
}

// Named summits a line passes within `within` metres of (a planned route or a recorded track), in the order reached.
export function peaksAlong(osm,points,within=60){
  if(!(points?.length>1))return [];const found=[];
  for(const n of osm.elements||[]){if(n.type!=='node'||n.tags?.natural!=='peak'||!n.tags.name||!validPoint({lat:n.lat,lng:n.lon}))continue;const p={lat:n.lat,lng:n.lon};
    let best=Infinity,at=0;for(let i=1;i<points.length;i++){const d=distance([p,project(p,points[i-1],points[i])]);if(d<best){best=d;at=i;}}
    if(best<=within){const ele=Number.parseFloat(n.tags.ele);found.push({name:n.tags.name,...(Number.isFinite(ele)?{ele}:{}),at});}}
  return found.sort((a,b)=>a.at-b.at).map(({at,...peak})=>peak);
}
// Named trails and summits along a recorded track (no routing): each stretch of the track counts for the named path
// within 25 m of it. Used to suggest a name for a hike.
export function describeTrack(osm,points){
  const every=Math.max(1,Math.ceil((points?.length||0)/600)),track=(points||[]).filter((p,i,a)=>i%every===0||i===a.length-1);
  if(track.length<2)return {trails:[],peaks:[]};
  const nodes=new Map();for(const n of osm.elements||[])if(n.type==='node')nodes.set(n.id,{lat:n.lat,lng:n.lon});
  // Segments of named paths, bucketed by ~1 km cells so each track point checks only nearby ones.
  const cell=p=>`${Math.floor(p.lat*100)},${Math.floor(p.lng*100)}`,grid=new Map();
  for(const way of osm.elements||[]){const name=way.tags?.name;if(way.type!=='way'||!name||!walkable(way.tags))continue;
    for(let i=1;i<(way.nodes||[]).length;i++){const a=nodes.get(way.nodes[i-1]),b=nodes.get(way.nodes[i]);if(!a||!b)continue;
      for(const key of new Set([cell(a),cell(b)])){if(!grid.has(key))grid.set(key,[]);grid.get(key).push({a,b,name});}}}
  const nameAt=p=>{const [la,ln]=cell(p).split(',').map(Number);let best=25,name='';
    for(let x=-1;x<=1;x++)for(let y=-1;y<=1;y++)for(const s of grid.get(`${la+x},${ln+y}`)||[]){const d=distance([p,project(p,s.a,s.b)]);if(d<best){best=d;name=s.name;}}return name;};
  const by=new Map();let prev=nameAt(track[0]);
  for(let i=1;i<track.length;i++){const name=nameAt(track[i]),m=distance([track[i-1],track[i]]);if(name&&name===prev)by.set(name,(by.get(name)||0)+m);prev=name;}
  return {trails:[...by].map(([name,m])=>({name,m:Math.round(m)})).filter(t=>!GENERIC.test(t.name)),peaks:peaksAlong(osm,track)};
}
