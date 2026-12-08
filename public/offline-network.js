// The walking network saved with an offline map, so a route can be snapped and edited with no signal.
// The network is saved in NETWORK_CELL squares (1/50 degree, about 2 km) from /api/network-cell/<i>/<j>.json, stored
// with the map's tiles (packs.js) and read back here when /api/snap cannot be reached.
import {routeOnGraph} from './routing.js';
export const NETWORK_CELL=50;// cells per degree
export const MAX_NETWORK_CELLS=400;// a map larger than this saves no network (about 1,700 km²)
const SNAP_CELLS=64;// at most this many cells are joined for one leg (memory on a phone)
const cellUrl=(i,j)=>`${location.origin}/api/network-cell/${i}/${j}.json`;
const cellsIn=(b,out)=>{for(let i=Math.floor(b.s*NETWORK_CELL);i<=Math.floor(b.n*NETWORK_CELL);i++)for(let j=Math.floor(b.w*NETWORK_CELL);j<=Math.floor(b.e*NETWORK_CELL);j++)out.add(cellUrl(i,j));return out;};
/** The cell URLs covering boxes ({s,w,n,e}), or none when there are more than `max`. */
export function networkCells(boxes,max=MAX_NETWORK_CELLS){const out=new Set();for(const b of boxes){cellsIn(b,out);if(out.size>max)return [];}return [...out];}
/** Cells joined into one network. A way crossing a cell edge is in both cells, whole: one copy is kept. A street the
 * server split into pieces (sidewalk marking) keeps every piece, and made-up negative ids (AI-detected sidewalks, cut
 * nodes) are numbered by each cell on its own, so they are renamed per cell. */
export function joinCells(nets){
  const seen=new Set(),elements=[];
  nets.forEach((net,c)=>{const id=v=>typeof v==='number'&&v<0?`c${c}:${v}`:v;
    for(const e of net.elements||[]){const x=e.type==='way'?{...e,id:id(e.id),nodes:e.nodes.map(id)}:e.type==='node'?{...e,id:id(e.id)}:e;
      const k=x.type+':'+x.id+(x.type==='way'?':'+x.nodes.join(','):'');if(!seen.has(k)){seen.add(k);elements.push(x);}}});
  return {elements};
}
// The last few joined networks, keyed by the cells found, so taps in the same area reuse one routing graph and cells
// saved later are used at once.
const merged=new Map();
async function networkFor(cells,cache){
  const hits=[];for(const url of cells){const hit=await cache.match(url);if(hit)hits.push([url,hit]);}
  if(!hits.length)return null;
  const key=hits.map(h=>h[0]).join('|');if(merged.has(key)){const v=merged.get(key);merged.delete(key);merged.set(key,v);return v;}
  const nets=[];for(const [,hit] of hits){try{nets.push(await hit.json());}catch{}}
  if(!nets.length)return null;
  const value=joinCells(nets);merged.set(key,value);if(merged.size>2)merged.delete(merged.keys().next().value);return value;
}
/** A leg routed on the networks saved with offline maps, or null when none covers it. `pad` cells either side. */
export async function snapSaved({start,end,lenient},cacheName,pad=1){
  const d=pad/NETWORK_CELL,box={s:Math.min(start.lat,end.lat)-d,n:Math.max(start.lat,end.lat)+d,w:Math.min(start.lng,end.lng)-d,e:Math.max(start.lng,end.lng)+d};
  const cells=networkCells([box],SNAP_CELLS);if(!cells.length)return null;
  // Cache Storage may be unavailable while the older IndexedDB trip is still readable.
  let net;
  try{net=await networkFor(cells,await caches.open(cacheName));}catch{return null;}
  if(!net)return null;
  return {...routeOnGraph(net,start,end,{...(lenient?{maxSnap:1500}:{}),reuse:true}),stale:true};
}

// A transport failure can still use a cached leg or either downloaded walking graph.
export function snapOffline(offline,data,cacheName){
  return offline.snap(data,async()=>{
    // A saved area that reaches only one end may fail where the trip's own graph succeeds: try that first.
    let savedError;
    const saved=await snapSaved(data,cacheName).catch(e=>{savedError=e;return null;});
    if(saved)return saved;
    const net=await offline.getJSON('network').catch(()=>null);
    const bounds=net?.bounds;
    const inside=p=>p.lat>=bounds.south&&p.lat<=bounds.north&&p.lng>=bounds.west&&p.lng<=bounds.east;
    if(net&&(!bounds||inside(data.start)&&inside(data.end))){
      try{return {...routeOnGraph(net,data.start,data.end,data.lenient?{maxSnap:1500}:{}),stale:true};}
      catch(e){throw savedError??e;} // both graphs failed: the saved area's reason is the closer one
    }
    if(savedError)throw savedError;
    throw new TypeError("Can't reach your server. Use Straight line for now, or save an offline area.");
  });
}
