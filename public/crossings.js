import {serverFetch} from './reachability.js';
// Where the open route passes under or over a road, railway or culvert (found by the server from OpenStreetMap).
// Both maps and the elevation profile read the same list; it refreshes shortly after the route stops changing.
import {keyOf,distance} from './geo.js';
let state={key:'',list:[]},timer=null,seq=0;
export const crossingsFor=points=>points.length>1&&state.key===keyOf(points)?state.list:[];
function set(key,list){state={key,list};window.dispatchEvent(new CustomEvent('crossingschange'));}
export function refreshCrossings(points){
  clearTimeout(timer);const key=points.length>1?keyOf(points):'';if(key===state.key)return;
  if(!key)return set('',[]);if(state.list.length)set('',[]);
  timer=setTimeout(async()=>{const mine=++seq;try{const r=await serverFetch('/api/crossings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({points:points.map(({lat,lng})=>({lat,lng}))})});
    if(!r.ok||mine!==seq)return;const value=await r.json();if(mine===seq)set(key,Array.isArray(value.crossings)?value.crossings:[]);}catch{/* offline: no crossings shown */}},1200);
}
// The part of the route between two distances along it (metres), as [lat,lng] pairs.
export function stretch(points,from,to){const out=[];let along=0;
  for(let i=1;i<points.length;i++){const a=points[i-1],b=points[i],d=distance([a,b]);if(d>0){const at=t=>[a.lat+(b.lat-a.lat)*t,a.lng+(b.lng-a.lng)*t];
    if(along+d>=from&&along<=to){if(!out.length)out.push(at(Math.max(0,(from-along)/d)));if(along+d<=to)out.push([b.lat,b.lng]);else{out.push(at((to-along)/d));break;}}}along+=d;}
  return out;}
export const crossingLabel=c=>c.kind==='under'?`Passes under ${c.name}${c.via==='culvert'?' through a culvert':c.via==='underpass'?' (underpass)':''}`
  :c.kind==='over'?`Goes over ${c.name}${c.via==='footbridge'?' on a footbridge':''}`:`Crosses ${c.name}: no bridge or underpass is mapped here`;
export const crossingTag=c=>c.kind==='under'?'Under':c.kind==='over'?'Over':'?';

// Crossings of any line (a recorded hike, a route preview), apart from the open route's: cached per line. Long tracks
// are thinned to 3,000 points; the stretches are measured on the same thinned line.
const others=new Map();
export async function crossingsOf(points){
  const pts=points.length>3000?points.filter((_,i)=>i%Math.ceil(points.length/3000)===0).concat([points.at(-1)]):points;
  const key=keyOf(pts);if(others.has(key))return others.get(key);
  const task=serverFetch('/api/crossings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({points:pts.map(({lat,lng})=>({lat,lng}))})})
    .then(r=>{if(r.status>=500)throw Error(r.status);return r.ok?r.json():{crossings:[]};}).then(v=>({points:pts,list:Array.isArray(v.crossings)?v.crossings:[]}))
    // Offline or a server error: none drawn now, and asked again next time (not remembered as none).
    .catch(()=>{if(others.get(key)===task)others.delete(key);return {points:pts,list:[]};});
  others.set(key,task);if(others.size>20)others.delete(others.keys().next().value);return task;
}
/** The parts of a line that pass under a road or railway, as [lat,lng] lists. */
export const underPaths=({points,list})=>list.filter(c=>c.kind==='under').map(c=>c.swap?c.swap.path:stretch(c.pts||points,c.from,c.to)).filter(s=>s.length>1);
/** Crossings of a paused track, segment by segment: a jump across a road during a pause is not a crossing. */
export async function crossingsOfSegments(segments){const parts=await Promise.all(segments.filter(s=>s.length>1).map(crossingsOf));
  return {points:parts[0]?.points||[],list:parts.flatMap(p=>p.list.map(c=>({...c,pts:p.points})))};}
/** A drawn line ([lat,lng] lists) with each drifted crossing redrawn through the mapped passage it went through.
 *  Display only: the recorded points are never changed. */
export function throughPassages(lines,{list}){
  const swaps=list.filter(c=>c.swap);if(!swaps.length)return lines;
  const d=(a,b)=>Math.hypot((a[0]-b[0])*110540,(a[1]-b[1])*111320*Math.cos(a[0]*Math.PI/180));
  return lines.map(line=>{let out=line;for(const {swap} of swaps){
    let ai=-1,bi=-1,ad=25,bd=25;out.forEach((p,i)=>{const x=d(p,swap.from),y=d(p,swap.to);if(x<ad){ad=x;ai=i;}if(y<bd){bd=y;bi=i;}});
    if(ai>=0&&bi>ai)out=[...out.slice(0,ai+1),...swap.path,...out.slice(bi)];}return out;});
}
/** The bridge decks over a line ([lat,lng] lists): drawn on top, they make the line pass beneath the road. */
export const deckPaths=({list})=>list.filter(c=>c.kind==='under'&&Array.isArray(c.deck)&&c.deck.length>1).map(c=>c.deck);
const deckColours=()=>document.body.classList.contains('dark')||document.body.classList.contains('night')?{edge:'#151917',road:'#6a6f6c'}:{edge:'#9aa39a',road:'#ffffff'};
// On the vector maps a bridge over a route or track is drawn by the map itself, over the line: its own bridge layers
// are copied above the route, cut to the ground around each place the line passes under, so the line runs beneath the
// real deck (its width, both carriageways, the map's colours). Returns whether that is possible here (else the dots).
const covers=new Map();
// The basemap's filters may use the older syntax (["==","kind","highway"], ["!has","x"]), which cannot be combined with
// an expression: the common forms, rewritten as expressions.
const field=k=>k==='$type'?['geometry-type']:k==='$id'?['id']:['get',k];
function asExpression(f){if(!Array.isArray(f))return f;const [op,...a]=f;
  if(op==='all'||op==='any')return [op,...a.map(asExpression)];if(op==='none')return ['!',['any',...a.map(asExpression)]];
  if(typeof a[0]!=='string')return f;
  if(op==='has')return ['has',a[0]];if(op==='!has')return ['!',['has',a[0]]];
  if(op==='in'||op==='!in'){const m=['match',field(a[0]),a.slice(1),true,false];return op==='in'?m:['!',m];}
  if(['==','!=','<','>','<=','>='].includes(op))return [op,field(a[0]),a[1]];return f;}
export function coverBridges(map,key,list){const ml=map?._ml;if(!ml)return false;
  for(const id of covers.get(key)?.ids||[])map._removeStyleLayer(id);covers.delete(key);
  const base=(ml.getStyle()?.layers||[]).filter(l=>/^bm-roads_bridges/.test(l.id)&&l.type==='line');if(!base.length)return false;
  const spots=list.filter(c=>c.kind==='under'&&c.via==='bridge'&&Number.isFinite(c.lat)&&Number.isFinite(c.lng));if(!spots.length)return true;
  const R=150,box={type:'MultiPolygon',coordinates:spots.map(c=>{const dy=R/110540,dx=R/(111320*Math.cos(c.lat*Math.PI/180));return [[[c.lng-dx,c.lat-dy],[c.lng+dx,c.lat-dy],[c.lng+dx,c.lat+dy],[c.lng-dx,c.lat+dy],[c.lng-dx,c.lat-dy]]];})};
  const ids=[];base.forEach((l,i)=>{const id=`cover-${key}-${i}`;try{map._addStyleLayer({...l,id,filter:l.filter?['all',asExpression(l.filter),['within',box]]:['within',box]},455);ids.push(id);}catch{}});
  covers.set(key,{map,list,ids});return true;}
// The basemap was drawn again (a theme change, another map): the copies follow it.
window.addEventListener('basemaplayers',()=>{for(const [key,{map,list}] of [...covers])coverBridges(map,key,list);});
export const coveredUnder=c=>c.kind==='under'&&c.via==='bridge';
/** Draws the underpass parts (dots on a white edge) and, over them, the road's deck, into a map layer group. */
export function drawUnder(group,paths,decks=[]){for(const part of paths){L.polyline(part,{color:'#ffffff',weight:11,opacity:1,interactive:false}).addTo(group);L.polyline(part,{color:'#1d2b26',weight:6,dashArray:'0.1 15',lineCap:'round',opacity:1,interactive:false,className:'route-under'}).addTo(group);}
  const c=deckColours();for(const d of decks){L.polyline(d,{color:c.edge,weight:16,lineCap:'butt',opacity:1,interactive:false}).addTo(group);L.polyline(d,{color:c.road,weight:12,lineCap:'butt',opacity:1,interactive:false}).addTo(group);}}
