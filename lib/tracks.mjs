import {distance} from './geo.mjs';
import {trackSegments} from '../public/geo.js';
import {walkable,nodeOpen} from '../public/routing.js';
// "Trails you have walked": recorded GPS tracks become walkable paths for snapping, so a trail that is not on
// OpenStreetMap (an unofficial path) can be followed after you have hiked it once. Only tracks the person may
// see are used: their own, and tracks other people shared with them. Tracks join the mapped network where they
// pass within JOIN metres of a mapped node (and join each other the same way), so a route can switch between
// mapped trails and walked ones.
const STEP=8,JOIN=15,CELL=0.0003;// ~8 m track spacing; joins within 15 m; ~30 m grid cells.
// A hike never opens ground the router leaves out. Where it runs along a closed way (a path or road the map marks
// private, no access or no foot traffic) for CLOSED_RUN metres or more, or passes within CLOSE metres of a closed gate,
// that stretch is not added. A brief crossing of a closed way stays, so a trail that crosses one is not cut.
const CLOSE=10,CLOSED_RUN=30;
const closedWay=t=>t.area!=='yes'&&!walkable(t)&&walkable({highway:t.highway});

const metres=(a,b)=>distance([a,b]);
// Even spacing removes GPS jitter while keeping the trail's shape.
export function simplify(points,step=STEP){const out=[];for(const p of points){if(!out.length||metres(out.at(-1),p)>=step)out.push({lat:p.lat,lng:p.lng});}const last=points.at(-1);if(last&&out.length&&metres(out.at(-1),last)>0)out.push({lat:last.lat,lng:last.lng});return out;}

// A least-recently-used cache bounded by the total weight of its entries (points, characters) and optionally a count;
// the newest is always kept. Used for the server's per-person track and network caches.
export function weighedCache(limit,count=Infinity){const map=new Map();let total=0;return {
  get(key){const e=map.get(key);if(e){map.delete(key);map.set(key,e);}return e?.value;},
  delete(key){const e=map.get(key);if(e){map.delete(key);total-=e.weight;}},
  set(key,value,weight){const old=map.get(key);if(old){map.delete(key);total-=old.weight;}map.set(key,{value,weight});total+=weight;
    for(const [k,e] of map){if(total<=limit&&map.size<=count||map.size<=1)break;map.delete(k);total-=e.weight;}return value;},
  prune(drop){for(const [k,e] of map)if(drop(e.value)){map.delete(k);total-=e.weight;}}};}
// How many merged networks have been built (tests check that repeated snaps reuse one).
export const merges={count:0};
export function withTracks(network,tracks,box){
  const inBox=p=>p.lat>=box.south&&p.lat<=box.north&&p.lng>=box.west&&p.lng<=box.east;
  if(!tracks.some(track=>track.points?.some(inBox)))return {network,used:0,isTrackPoint:()=>false};
  merges.count++;
  const nodes=new Map(),ways=[],other=[];
  for(const e of network.elements){if(e.type==='node')nodes.set(e.id,e);else if(e.type==='way')ways.push({...e,nodes:e.nodes.slice()});else other.push(e);}
  // Mapped path segments on a coarse grid, so a track point finds the paths near it quickly.
  const segs=new Map(),cell=(lat,lng)=>`${Math.floor(lat/CELL)},${Math.floor(lng/CELL)}`;
  ways.forEach((w,wi)=>{for(let k=1;k<w.nodes.length;k++){const a=nodes.get(w.nodes[k-1]),b=nodes.get(w.nodes[k]);if(!a||!b)continue;
    const r0=Math.floor(Math.min(a.lat,b.lat)/CELL)-1,r1=Math.floor(Math.max(a.lat,b.lat)/CELL)+1,c0=Math.floor(Math.min(a.lon,b.lon)/CELL)-1,c1=Math.floor(Math.max(a.lon,b.lon)/CELL)+1;
    if((r1-r0)*(c1-c0)>400)continue;// very long segments (highways) are not trail junctions
    for(let r=r0;r<=r1;r++)for(let c=c0;c<=c1;c++){const key=`${r},${c}`;if(!segs.has(key))segs.set(key,[]);segs.get(key).push({wi,a:w.nodes[k-1],b:w.nodes[k]});}}});
  // Closed ways and gates, and the walkable ways beside them, on the same grid, sampled along each segment so a long
  // straight one is found too: a point is on a closed way when one lies within CLOSE metres and no walkable way is nearer.
  const access=new Map(),mark=(lat,lng,v)=>{const r=Math.floor(lat/CELL),c=Math.floor(lng/CELL);for(let i=-1;i<=1;i++)for(let j=-1;j<=1;j++){const k=`${r+i},${c+j}`;if(!access.has(k))access.set(k,[]);access.get(k).push(v);}};
  let anyClosed=false;
  for(const n of nodes.values())if(n.tags&&!nodeOpen(n.tags)){anyClosed=true;mark(n.lat,n.lon,{gate:n});}
  for(const w of ways){if(!w.tags?.highway)continue;const closed=closedWay(w.tags);if(!closed&&!walkable(w.tags))continue;anyClosed||=closed;
    for(let k=1;k<w.nodes.length;k++){const a=nodes.get(w.nodes[k-1]),b=nodes.get(w.nodes[k]);if(!a||!b)continue;
      const steps=Math.ceil(Math.max(Math.abs(a.lat-b.lat),Math.abs(a.lon-b.lon))/CELL)||1,seen=new Set();
      for(let s=0;s<=steps;s++){const lat=a.lat+(b.lat-a.lat)*s/steps,lng=a.lon+(b.lon-a.lon)*s/steps,key=`${Math.floor(lat/CELL)},${Math.floor(lng/CELL)}`;if(seen.has(key))continue;seen.add(key);mark(lat,lng,{a,b,closed});}}}
  const accessAt=p=>{let closedD=Infinity,openD=Infinity;for(const v of access.get(`${Math.floor(p.lat/CELL)},${Math.floor(p.lng/CELL)}`)||[]){
      if(v.gate){if(metres(p,{lat:v.gate.lat,lng:v.gate.lon})<=CLOSE)return 'gate';continue;}
      const d=metres(p,project(p,v.a,v.b));if(v.closed)closedD=Math.min(closedD,d);else openD=Math.min(openD,d);}
    return closedD<=CLOSE&&closedD<openD?'way':null;};
  // A run without the closed stretches: split where it runs along a closed way for CLOSED_RUN metres, or passes a gate.
  const openParts=run=>{if(!anyClosed)return [run];const at=run.map(accessAt),drop=at.map(v=>v==='gate');
    for(let i=0;i<run.length;i++){if(at[i]!=='way')continue;let j=i,m=0;while(j+1<run.length&&at[j+1]==='way'){m+=metres(run[j],run[j+1]);j++;}if(m>=CLOSED_RUN)for(let k=i;k<=j;k++)drop[k]=true;i=j;}
    const parts=[];let cur=[];run.forEach((p,i)=>{if(drop[i]){if(cur.length)parts.push(cur);cur=[];}else cur.push(p);});if(cur.length)parts.push(cur);return parts;};
  const project=(p,a,b)=>{const s=Math.cos(p.lat*Math.PI/180),dx=(b.lon-a.lon)*s,dy=b.lat-a.lat,t=Math.max(0,Math.min(1,((p.lng-a.lon)*s*dx+(p.lat-a.lat)*dy)/(dx*dx+dy*dy||1)));return {lat:a.lat+(b.lat-a.lat)*t,lng:a.lon+(b.lon-a.lon)*t,t};};
  const trackGrid=new Map(),elements=[];let id=-1,used=0;const trackKeys=new Set(),splits=new Map();
  const nearestTrack=p=>{let best=null,bd=JOIN;const [r,c]=cell(p.lat,p.lng).split(',').map(Number);for(let i=-1;i<=1;i++)for(let j=-1;j<=1;j++)for(const n of trackGrid.get(`${r+i},${c+j}`)||[]){const d=metres(p,n);if(d<bd){bd=d;best=n;}}return best;};
  const nearestSeg=p=>{let best=null,bd=JOIN;for(const sg of segs.get(cell(p.lat,p.lng))||[]){const q=project(p,nodes.get(sg.a),nodes.get(sg.b)),d=metres(p,q);if(d<bd){bd=d;best={...sg,q};}}return best;};
  for(const track of tracks){
    // A paused stretch is not walked: each segment between pauses is its own run.
    const runs=[];for(const seg of trackSegments(track.points||[],track.pauses)){let run=[];for(const p of seg){if(inBox(p))run.push(p);else if(run.length){runs.push(...openParts(run));run=[];}}if(run.length)runs.push(...openParts(run));}
    for(const r of runs){
      const pts=simplify(r);if(pts.length<2)continue;used++;
      const ids=pts.map(p=>{const nid=id--;elements.push({type:'node',id:nid,lat:p.lat,lon:p.lng});return nid;});
      elements.push({type:'way',id:id--,nodes:ids,tags:{highway:'path',name:'Your recorded track',source:'track'}});
      pts.forEach((p,i)=>{
        // Join a mapped path wherever the track passes within JOIN metres of it, by adding a junction on that path. A
        // junction within half a metre of the segment's end or of another junction is that node: two at one spot would
        // make a zero-length step, which the router drops, cutting the mapped path in two.
        const sg=nearestSeg(p);
        if(sg){const A=nodes.get(sg.a),B=nodes.get(sg.b),key=`${sg.wi}|${sg.a}|${sg.b}`,span=metres({lat:A.lat,lng:A.lon},{lat:B.lat,lng:B.lon});
          if(!splits.has(key))splits.set(key,{...sg,list:[]});const list=splits.get(key).list;
          let jid=sg.q.t*span<.5?sg.a:(1-sg.q.t)*span<.5?sg.b:list.find(x=>Math.abs(x.t-sg.q.t)*span<.5)?.id;
          if(jid===undefined){jid=id--;elements.push({type:'node',id:jid,lat:sg.q.lat,lon:sg.q.lng});list.push({t:sg.q.t,id:jid});}
          elements.push({type:'way',id:id--,nodes:[ids[i],jid],tags:{highway:'path',source:'track-join'}});}
        // …and join tracks walked before (the same unmapped trail hiked twice).
        const n=nearestTrack(p);if(n)elements.push({type:'way',id:id--,nodes:[ids[i],n.id],tags:{highway:'path',source:'track-join'}});
      });
      pts.forEach((p,i)=>{const k=cell(p.lat,p.lng);if(!trackGrid.has(k))trackGrid.set(k,[]);trackGrid.get(k).push({id:ids[i],lat:p.lat,lng:p.lng});trackKeys.add(p.lat+','+p.lng);});
    }
  }
  // Insert the junctions into the mapped ways, in order along each segment.
  for(const sp of splits.values()){const w=ways[sp.wi];for(let k=1;k<w.nodes.length;k++)if(w.nodes[k-1]===sp.a&&w.nodes[k]===sp.b){w.nodes.splice(k,0,...sp.list.sort((x,y)=>x.t-y.t).map(x=>x.id));break;}}
  return {network:{...network,elements:[...nodes.values(),...other,...ways,...elements]},used,isTrackPoint:p=>trackKeys.has(p.lat+','+p.lng)};
}
