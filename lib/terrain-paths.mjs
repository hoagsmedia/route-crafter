import {setImmediate as nextTurn} from 'node:timers/promises';
import {distance,simplifyLine} from '../public/geo.js';
import {validPoint,walkable} from '../public/routing.js';

const streets=new Set(['residential','service','unclassified','tertiary','secondary','primary','living_street','pedestrian']);

// Network areas round out to cache boundaries and contain whole OSM ways. Clip each edge before simplifying:
// a street can cross the grid with both ends outside, or leave and re-enter it.
function clip(a,b,{west,south,east,north}){
  let start=0,end=1;
  for(const [v,d,lo,hi] of [[a.lng,b.lng-a.lng,west,east],[a.lat,b.lat-a.lat,south,north]]){
    if(!d){if(v<lo||v>hi)return;continue;}
    const t=(lo-v)/d,u=(hi-v)/d;
    start=Math.max(start,Math.min(t,u));end=Math.min(end,Math.max(t,u));
    if(start>=end)return;
  }
  const at=t=>({lat:a.lat+(b.lat-a.lat)*t,lng:a.lng+(b.lng-a.lng)*t});
  return [start===0?a:at(start),end===1?b:at(end)];
}

// The Watch asks for the 7 km round you: 20,000 points covers a dense city centre (downtown San Diego: 3,305).
export function compactPaths(elements,box,limit=20000){
  const nodes=new Map(),pieces=[];
  for(const e of elements)if(e.type==='node'){
    const p={lat:e.lat,lng:e.lon};if(validPoint(p))nodes.set(e.id,p);
  }
  let count=0;
  for(const w of elements){
    if(w.type!=='way'||!walkable(w.tags))continue;
    const highway=w.tags.highway;let run=[];
    function finish(){
      if(run.length<2)return;
      const line=simplifyLine(run,3),p=[];
      for(const v of line){
        const lat=+v.lat.toFixed(5),lng=+v.lng.toFixed(5);
        if(lat!==p.at(-2)||lng!==p.at(-1))p.push(lat,lng);
      }
      if(p.length>=4){pieces.push({line:{k:streets.has(highway)?0:1,p},service:highway==='service',length:distance(line)});count+=p.length/2;}
      run=[];
    }
    let prev;
    for(const id of w.nodes||[]){
      const next=nodes.get(id),edge=prev&&next&&clip(prev,next,box);
      if(edge){
        if(run.at(-1)!==edge[0]){finish();run=[edge[0]];}
        run.push(edge[1]);
      }else finish();
      prev=next;
    }
    finish();
  }
  if(count<=limit)return pieces.map(v=>v.line);
  pieces.sort((a,b)=>Number(a.service)-Number(b.service)||b.length-a.length);
  const kept=[];let left=limit;
  for(const {line} of pieces){const n=line.p.length/2;if(n<=left){kept.push(line);left-=n;}if(left<2)break;}
  return kept;
}

// A grid can be 60 km on each side; the network accepts 60 km on its diagonal and a degree of longitude.
// Only split when needed. Adjacent downloads can return the same way; join by OSM id before clipping.
export async function terrainPaths(networks,box,timeout=10000){
  const {south,west,north,east}=box,sw={lat:south,lng:west},ne={lat:north,lng:east};
  const rows=Math.max(1,Math.ceil(distance([sw,ne])/59000)),cols=Math.max(rows,Math.ceil((east-west)/0.94));
  let timer,expired=false;
  async function load(){
    if(cols===1){
      const net=await networks.get([sw,ne],{margin:0});
      if(!expired)return compactPaths(net.elements,box);
    }else{
      const nodes=new Map(),ways=new Map();
      for(let r=0;r<rows;r++)for(let c=0;c<cols;c++){
        const corner=(i,j)=>({lat:south+(north-south)*i/rows,lng:west+(east-west)*j/cols});
        const net=await networks.get([corner(r,c),corner(r+1,c+1)],{margin:0});
        if(expired)return;
        for(const e of net.elements)if(e.type==='node')nodes.set(e.id,e);else if(e.type==='way')ways.set(e.id,e);
      }
      return compactPaths([...nodes.values(),...ways.values()],box);
    }
  }
  // Shared network downloads may finish for another caller. After the deadline, skip all remaining path work.
  try{return await Promise.race([load(),new Promise(resolve=>{timer=setTimeout(()=>{expired=true;resolve();},timeout);})]);}
  catch{return undefined;}finally{clearTimeout(timer);}
}

// The height queue stays independent of the map service. If heights win the race the phone can display them
// immediately and re-read this box once, after the path deadline. Plain and enriched callers share the same DEM.
export function watchGridCache(terrain,networks){
  const cache=new Map(),building=new Map();let queue=Promise.resolve();
  function remember(key,value){
    cache.set(key,value);
    if(cache.size>128)cache.delete(cache.keys().next().value);
  }
  return async(box,adaptive,paths)=>{
    const key=JSON.stringify([box,adaptive,false]),pathKey=JSON.stringify([box,adaptive,true]);
    let base=cache.get(key)||building.get(key);
    if(!base){
      if(building.size>=16)throw Object.assign(Error('Terrain is busy. Try again in a moment.'),{status:503});
      base={};
      base.grid=queue.then(()=>terrain.watchGrid(box,adaptive,b=>{
        base.bounds=b;base.startPaths?.();delete base.startPaths;
      })).then(grid=>{remember(key,base);return grid;}).catch(error=>{cache.delete(pathKey);throw error;}).finally(()=>building.delete(key));
      building.set(key,base);queue=base.grid.catch(()=>{});
    }
    if(!paths)return base.grid;
    let layer=cache.get(pathKey);
    if(layer?.base!==base||Date.now()>=layer.retryAt){
      layer={base,pending:true,retryAt:Infinity};remember(pathKey,layer);
      const start=()=>terrainPaths(networks,base.bounds).then(lines=>{
        layer.lines=lines;layer.pending=false;
        if(!lines)layer.retryAt=Date.now()+60000;
      });
      if(base.bounds)start();else base.startPaths=start;
    }
    const grid=await base.grid;
    if(layer.pending)await nextTurn(); // Let a hot network finish without waiting for cold I/O.
    if(layer.lines)return {...grid,paths:layer.lines};
    return layer.pending?{...grid,pathsPending:true}:grid;
  };
}
