import {distance} from './geo.mjs';
import {trackSegments} from '../public/geo.js';
// "Trails you have walked": recorded GPS tracks become walkable paths for snapping, so a trail that is not on
// OpenStreetMap (an unofficial path) can be followed after you have hiked it once. Only tracks the person may
// see are used: their own, and tracks other people shared with them. Tracks join the mapped network where they
// pass within JOIN metres of a mapped node (and join each other the same way), so a route can switch between
// mapped trails and walked ones.
const STEP=8,JOIN=15,CELL=0.0003;// ~8 m track spacing; joins within 15 m; ~30 m grid cells.

const metres=(a,b)=>distance([a,b]);
// Even spacing removes GPS jitter while keeping the trail's shape.
export function simplify(points,step=STEP){const out=[];for(const p of points){if(!out.length||metres(out.at(-1),p)>=step)out.push({lat:p.lat,lng:p.lng});}const last=points.at(-1);if(last&&out.length&&metres(out.at(-1),last)>0)out.push({lat:last.lat,lng:last.lng});return out;}

export function withTracks(network,tracks,box){
  const inBox=p=>p.lat>=box.south&&p.lat<=box.north&&p.lng>=box.west&&p.lng<=box.east;
  if(!tracks.some(track=>track.points?.some(inBox)))return {network,used:0,isTrackPoint:()=>false};
  const nodes=new Map(),ways=[],other=[];
  for(const e of network.elements){if(e.type==='node')nodes.set(e.id,e);else if(e.type==='way')ways.push({...e,nodes:e.nodes.slice()});else other.push(e);}
  // Mapped path segments on a coarse grid, so a track point finds the paths near it quickly.
  const segs=new Map(),cell=(lat,lng)=>`${Math.floor(lat/CELL)},${Math.floor(lng/CELL)}`;
  ways.forEach((w,wi)=>{for(let k=1;k<w.nodes.length;k++){const a=nodes.get(w.nodes[k-1]),b=nodes.get(w.nodes[k]);if(!a||!b)continue;
    const r0=Math.floor(Math.min(a.lat,b.lat)/CELL)-1,r1=Math.floor(Math.max(a.lat,b.lat)/CELL)+1,c0=Math.floor(Math.min(a.lon,b.lon)/CELL)-1,c1=Math.floor(Math.max(a.lon,b.lon)/CELL)+1;
    if((r1-r0)*(c1-c0)>400)continue;// very long segments (highways) are not trail junctions
    for(let r=r0;r<=r1;r++)for(let c=c0;c<=c1;c++){const key=`${r},${c}`;if(!segs.has(key))segs.set(key,[]);segs.get(key).push({wi,a:w.nodes[k-1],b:w.nodes[k]});}}});
  const project=(p,a,b)=>{const s=Math.cos(p.lat*Math.PI/180),dx=(b.lon-a.lon)*s,dy=b.lat-a.lat,t=Math.max(0,Math.min(1,((p.lng-a.lon)*s*dx+(p.lat-a.lat)*dy)/(dx*dx+dy*dy||1)));return {lat:a.lat+(b.lat-a.lat)*t,lng:a.lon+(b.lon-a.lon)*t,t};};
  const trackGrid=new Map(),elements=[];let id=-1,used=0;const trackKeys=new Set(),splits=new Map();
  const nearestTrack=p=>{let best=null,bd=JOIN;const [r,c]=cell(p.lat,p.lng).split(',').map(Number);for(let i=-1;i<=1;i++)for(let j=-1;j<=1;j++)for(const n of trackGrid.get(`${r+i},${c+j}`)||[]){const d=metres(p,n);if(d<bd){bd=d;best=n;}}return best;};
  const nearestSeg=p=>{let best=null,bd=JOIN;for(const sg of segs.get(cell(p.lat,p.lng))||[]){const q=project(p,nodes.get(sg.a),nodes.get(sg.b)),d=metres(p,q);if(d<bd){bd=d;best={...sg,q};}}return best;};
  for(const track of tracks){
    // A paused stretch is not walked: each segment between pauses is its own run.
    const runs=[];for(const seg of trackSegments(track.points||[],track.pauses)){let run=[];for(const p of seg){if(inBox(p))run.push(p);else if(run.length){runs.push(run);run=[];}}if(run.length)runs.push(run);}
    for(const r of runs){
      const pts=simplify(r);if(pts.length<2)continue;used++;
      const ids=pts.map(p=>{const nid=id--;elements.push({type:'node',id:nid,lat:p.lat,lon:p.lng});return nid;});
      elements.push({type:'way',id:id--,nodes:ids,tags:{highway:'path',name:'Your recorded track',source:'track'}});
      pts.forEach((p,i)=>{
        // Join a mapped path wherever the track passes within JOIN metres of it, by adding a junction on that path.
        const sg=nearestSeg(p);
        if(sg){const jid=id--;elements.push({type:'node',id:jid,lat:sg.q.lat,lon:sg.q.lng});const key=`${sg.wi}|${sg.a}|${sg.b}`;if(!splits.has(key))splits.set(key,{...sg,list:[]});splits.get(key).list.push({t:sg.q.t,id:jid});elements.push({type:'way',id:id--,nodes:[ids[i],jid],tags:{highway:'path',source:'track-join'}});}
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
