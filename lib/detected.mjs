// Sidewalks found by AI in aerial photos (the Tile2Net proof of concept: docs/ARCHITECTURE.md, "Sidewalk detection").
// They live only on this server, in DATA_DIR/detected-sidewalks.geojson: LineStrings of sidewalks that OpenStreetMap
// does not have. When a route is calculated they are added as footways tagged rc:detected=yes, joined at their ends to
// OSM path or street nodes (see addDetected for which joins are trusted). walkCost (public/routing.js) prefers them
// only a little over a residential street beside them.
import {readFileSync,statSync} from 'node:fs';
import {walkable,nodeOpen,footDirection} from '../public/routing.js';
const JOIN=15,SAME=1;// metres: from a detected sidewalk's end to the OSM node it joins; ends this close are one point
const metres=(a,b)=>Math.hypot((a.lat-b.lat)*110540,(a.lng-b.lng)*111320*Math.cos(a.lat*Math.PI/180));
const MAXSTEP=1000;// metres: a longer step between two points of a sidewalk is a data error (real ones are under 40 m)
// GeoJSON → [[{lat,lng},…],…], kept within sane bounds. A bad point or an over-long step ends a line there: its two
// sides become separate lines and are never bridged with a straight one. A malformed feature is skipped, not fatal.
export function parseDetected(geojson){const out=[];
  for(const f of Array.isArray(geojson?.features)?geojson.features:[]){const g=f?.geometry;if(f?.properties?.status&&f.properties.status!=='new')continue;
    const parts=g?.type==='LineString'?[g.coordinates]:g?.type==='MultiLineString'&&Array.isArray(g.coordinates)?g.coordinates:[];
    for(const c of parts){if(!Array.isArray(c))continue;let run=[];const flush=()=>{if(run.length>1)out.push(run);run=[];};
      for(const p of c){if(!(Array.isArray(p)&&Number.isFinite(p[0])&&Number.isFinite(p[1])&&Math.abs(p[1])<=85&&Math.abs(p[0])<=180)){flush();continue;}
        const q={lat:p[1],lng:p[0]};if(run.length&&metres(run.at(-1),q)>MAXSTEP)flush();run.push(q);}
      flush();}}
  return out;}
// Adds the detected sidewalks overlapping `bounds` to an OSM element list (returns a new list; OSM ways a join lands
// on are copied with the new node inserted). Rules, in order:
// - Candidates: a line end may join an OSM node or a new point on a street or path within JOIN; a point partway along
//   may join a street intersection within MID or a footpath within TOUCH. Ways on a bridge, in a tunnel, covered or on
//   another layer are never joined, and nodes or directions the router forbids (public/routing.js) are respected.
// - Lines that meet share a node; a line's own points are always its own, so it reaches the map only through joins.
// - Check: between each pair of neighbouring joins along the detected lines (D metres apart along them), the plain
//   map must link their join points within 1.5 × D + 30 m, in both directions. Failing joins are dropped, worst
//   first, until none fail; a connected set of lines needs two distinct join points left, or it is left out.
// So a detection that joins nothing cannot strand a route, and a false one cannot invent a crossing between streets
// that a fence, wall, water or grade separates.
const MID=10,TOUCH=3,STEP=5,SNAP=1.5,CACHE=256,PATHS=new Set(['footway','path','pedestrian','steps','cycleway','bridleway','track']);
const level=(t={})=>(t.bridge&&t.bridge!=='no')||(t.tunnel&&t.tunnel!=='no')||t.covered==='yes'||(t.layer!=null&&String(t.layer)!=='0')
  ||(t.indoor!=null&&t.indoor!=='no')||(t.level!=null&&!/^0(\.0+)?$/.test(String(t.level).trim()));
// Ground-level railways and freeways (lib/crossings.mjs structures, [lat,lng] pairs): nothing detected may cross one.
const BARRIER=s=>!s.bridge&&!s.tunnel&&(s.kind==='rail'||/^(motorway|trunk|motorway_link|trunk_link)$/.test(s.cls));
const crossesAny=(p,q,segs)=>{for(const [a,b] of segs){const d=(q.lng-p.lng)*(b.lat-a.lat)-(q.lat-p.lat)*(b.lng-a.lng);if(!d)continue;
  const t=((a.lng-p.lng)*(b.lat-a.lat)-(a.lat-p.lat)*(b.lng-a.lng))/d,u=((a.lng-p.lng)*(q.lat-p.lat)-(a.lat-p.lat)*(q.lng-p.lng))/d;if(t>=0&&t<=1&&u>=0&&u<=1)return true;}return false;};
const SAMPLES=200000;// points generated along detected lines for one area; beyond this the area is routed without them
const put=(m,k,v)=>{const a=m.get(k);if(a)a.push(v);else m.set(k,[v]);};
const push=(h,x)=>{h.push(x);let i=h.length-1;while(i){const u=(i-1)>>1;if(h[u][0]<=x[0])break;h[i]=h[u];i=u;}h[i]=x;};
const pop=h=>{const top=h[0],last=h.pop();if(h.length){let i=0;for(;;){let c=2*i+1;if(c>=h.length)break;if(c+1<h.length&&h[c+1][0]<h[c][0])c++;if(h[c][0]>=last[0])break;h[i]=h[c];i=c;}h[i]=last;}return top;};
const boxOf=pts=>{let s=Infinity,n=-Infinity,w=Infinity,e=-Infinity;for(const p of pts){if(p.lat<s)s=p.lat;if(p.lat>n)n=p.lat;if(p.lng<w)w=p.lng;if(p.lng>e)e=p.lng;}return {s,n,w,e};};
export function addDetected(elements,lines,bounds,structures=[]){
  const fence=[];for(const s of structures||[])if(BARRIER(s)&&Array.isArray(s.coords))for(let k=1;k<s.coords.length;k++){const [a,b]=[s.coords[k-1],s.coords[k]].map(([lat,lng])=>({lat,lng}));
    if(Math.max(a.lat,b.lat)>=bounds.south-.01&&Math.min(a.lat,b.lat)<=bounds.north+.01&&Math.max(a.lng,b.lng)>=bounds.west-.01&&Math.min(a.lng,b.lng)<=bounds.east+.01)fence.push([a,b]);}
  // Lines overlapping the area, with a point every STEP metres; a line crossing a railway or freeway is left out.
  const inside=[];let samples=0;
  for(const l of lines){const b=boxOf(l);if(b.n<bounds.south||b.s>bounds.north||b.e<bounds.west||b.w>bounds.east)continue;
    if(fence.length&&l.some((p,k)=>k&&crossesAny(l[k-1],p,fence)))continue;
    const d=[l[0]];let len=0;for(let k=1;k<l.length;k++){const q=l[k-1],p=l[k],m=metres(q,p),n=Math.ceil(m/STEP);len+=m;
      if((samples+=n)>SAMPLES)throw Error(`more than ${SAMPLES} detected points in this area`);for(let i=1;i<=n;i++)d.push({lat:q.lat+(p.lat-q.lat)*i/n,lng:q.lng+(p.lng-q.lng)*i/n});}
    if(len>=SAME&&d.length>1)inside.push(d);}
  if(!inside.length)return elements;
  const box={s:Infinity,n:-Infinity,w:Infinity,e:-Infinity};
  for(const l of inside){const b=boxOf(l),py=(JOIN+5)/110540,px=(JOIN+5)/(111320*Math.cos(Math.max(Math.abs(b.s),Math.abs(b.n))*Math.PI/180));
    box.s=Math.min(box.s,b.s-py);box.n=Math.max(box.n,b.n+py);box.w=Math.min(box.w,b.w-px);box.e=Math.max(box.e,b.e+px);}
  const inBox=p=>p.lat>=box.s&&p.lat<=box.n&&p.lng>=box.w&&p.lng<=box.e;
  // The plain walking graph, by the router's rules: open nodes, walkable ways, one-way footways.
  const pos=new Map(),open=new Set(),fwd=new Map(),nbr=new Map(),ground=new Set(),raised=new Set(),segs=[];
  for(const e of elements)if(e.type==='node'){pos.set(e.id,{lat:e.lat,lng:e.lon});if(nodeOpen(e.tags))open.add(e.id);}
  // Nodes of bridges, tunnels and other levels are never joined. The routing elements hold only walkable ways, so
  // the freeway and rail bridges come from the structures (their points, to the 6 decimals they are stored with).
  for(const e of elements)if(e.type==='way'&&level(e.tags))for(const id of e.nodes||[])raised.add(id);
  const decks=new Set();for(const s of structures||[])if((s.bridge||s.tunnel)&&Array.isArray(s.coords))for(const [lat,lng] of s.coords)decks.add(`${+(+lat).toFixed(6)},${+(+lng).toFixed(6)}`);
  if(decks.size)for(const [id,p] of pos)if(decks.has(`${+p.lat.toFixed(6)},${+p.lng.toFixed(6)}`))raised.add(id);
  elements.forEach((e,w)=>{if(e.type!=='way'||!walkable(e.tags))return;const t=e.tags,dir=footDirection(t),lv=level(t),path=PATHS.has(t.highway),ns=e.nodes||[];
    for(let i=1;i<ns.length;i++){const a=ns[i-1],b=ns[i],pa=pos.get(a),pb=pos.get(b);if(!pa||!pb||!open.has(a)||!open.has(b))continue;const len=metres(pa,pb);if(!len)continue;
      if(dir!==-1)put(fwd,a,[b,len]);if(dir!==1)put(fwd,b,[a,len]);
      if(!nbr.has(a))nbr.set(a,new Set());if(!nbr.has(b))nbr.set(b,new Set());nbr.get(a).add(b);nbr.get(b).add(a);
      if(lv){raised.add(a);raised.add(b);continue;}ground.add(a);ground.add(b);
      if(Math.max(pa.lat,pb.lat)>=box.s&&Math.min(pa.lat,pb.lat)<=box.n&&Math.max(pa.lng,pb.lng)>=box.w&&Math.min(pa.lng,pb.lng)<=box.e)segs.push({w,i,a,b,len,dir,path,cuts:[]});}});
  // Grids of ground-level nodes and edge pieces near the lines; a search covers its radius at this latitude.
  const C=.0002,cx=lng=>Math.floor(lng/C),cy=lat=>Math.floor(lat/C),nodeGrid=new Map(),edgeGrid=new Map();
  const cells=(p,r)=>{const dy=Math.ceil(r/110540/C)+1,dx=Math.ceil(r/(111320*Math.cos(p.lat*Math.PI/180))/C)+1,x=cx(p.lng),y=cy(p.lat),out=[];
    for(let i=-dx;i<=dx;i++)for(let j=-dy;j<=dy;j++)out.push(`${x+i},${y+j}`);return out;};
  // A node on any bridge, tunnel or other-level way is never joined, even where a ground way meets it.
  for(const id of ground){const p=pos.get(id);if(!raised.has(id)&&inBox(p))put(nodeGrid,`${cx(p.lng)},${cy(p.lat)}`,id);}
  for(const g of segs){const a=pos.get(g.a),b=pos.get(g.b),n=Math.max(1,Math.ceil(Math.max(Math.abs(a.lat-b.lat),Math.abs(a.lng-b.lng))/(C/2))),seen=new Set();
    for(let i=0;i<=n;i++){const p={lat:a.lat+(b.lat-a.lat)*i/n,lng:a.lng+(b.lng-a.lng)*i/n};if(!inBox(p))continue;const k=`${cx(p.lng)},${cy(p.lat)}`;if(!seen.has(k)){seen.add(k);put(edgeGrid,k,g);}}}
  // Join points: one object per OSM node or per point on an edge (points under 1 m apart on one edge are one).
  const nodeCand=new Map(),asNode=id=>{if(!nodeCand.has(id))nodeCand.set(id,{key:'n'+id,id,p:pos.get(id)});return nodeCand.get(id);};
  const asCut=(g,t)=>{const at=t*g.len;if(at<SNAP)return raised.has(g.a)?null:asNode(g.a);if(g.len-at<SNAP)return raised.has(g.b)?null:asNode(g.b);
    let c=g.cuts.find(c=>Math.abs(c.t*g.len-at)<SAME);
    if(!c){const a=pos.get(g.a),b=pos.get(g.b);c={key:`c${g.w}:${g.i}:${g.cuts.length}`,seg:g,t,p:{lat:a.lat+(b.lat-a.lat)*t,lng:a.lng+(b.lng-a.lng)*t}};g.cuts.push(c);}return c;};
  const project=(p,g)=>{const a=pos.get(g.a),b=pos.get(g.b),k=Math.cos(p.lat*Math.PI/180),dx=(b.lng-a.lng)*k,dy=b.lat-a.lat,len=dx*dx+dy*dy;
    const t=len?Math.max(0,Math.min(1,((p.lng-a.lng)*k*dx+(p.lat-a.lat)*dy)/len)):0;return {t,d:metres(p,{lat:a.lat+(b.lat-a.lat)*t,lng:a.lng+(b.lng-a.lng)*t})};};
  const candidates=(p,mid)=>{const r=mid?MID:JOIN,found=new Map(),add=c=>{const d=metres(p,c.p);if(d<r&&(!found.has(c)||found.get(c)>d)&&!(fence.length&&crossesAny(p,c.p,fence)))found.set(c,d);};
    for(const k of cells(p,r)){
      for(const id of nodeGrid.get(k)||[])if(!mid||(nbr.get(id)?.size||0)>=3)add(asNode(id));
      for(const g of edgeGrid.get(k)||[]){if(mid&&!g.path)continue;const {t,d}=project(p,g);const c=d<(mid?TOUCH:JOIN)&&asCut(g,t);if(c)add(c);}}
    return [...found].sort((x,y)=>x[1]-y[1]).map(x=>x[0]);};
  // The detected lines: ends that meet share an id; every other point gets its own.
  let next=-1e12;const endGrid=new Map();
  const endId=p=>{for(const k of cells(p,SAME))for(const e of endGrid.get(k)||[])if(metres(e.p,p)<=SAME)return e.id;const id=next--;put(endGrid,`${cx(p.lng)},${cy(p.lat)}`,{p,id});return id;};
  const lineIds=inside.map(l=>l.map((p,k)=>k===0||k===l.length-1?endId(p):next--));
  const dpos=new Map(),dadj=new Map();
  lineIds.forEach((ids,i)=>ids.forEach((id,k)=>{if(!dpos.has(id))dpos.set(id,inside[i][k]);if(k){const m=metres(inside[i][k-1],inside[i][k]);put(dadj,ids[k-1],[id,m]);put(dadj,id,[ids[k-1],m]);}}));
  // Joins, one per point of a line: its ends, and the nearest point to each target partway along (not near the ends).
  const joins=new Map(),addJoin=(id,cands)=>{if(!cands.length)return;const j=joins.get(id),p=dpos.get(id);
    if(!j)joins.set(id,{id,p,cands});else{for(const c of cands)if(!j.cands.includes(c))j.cands.push(c);j.cands.sort((x,y)=>metres(p,x.p)-metres(p,y.p));}};
  inside.forEach((l,i)=>{const ids=lineIds[i];addJoin(ids[0],candidates(l[0],false));addJoin(ids.at(-1),candidates(l.at(-1),false));
    let total=0;for(let k=1;k<l.length;k++)total+=metres(l[k-1],l[k]);
    let along=0;const best=new Map();
    for(let k=1;k<l.length-1;k++){along+=metres(l[k-1],l[k]);if(along<MID||total-along<MID)continue;
      const c=candidates(l[k],true)[0];if(!c)continue;const d=metres(l[k],c.p);if(!best.has(c)||best.get(c).d>d)best.set(c,{k,d});}
    for(const [c,{k}] of best)addJoin(ids[k],[c]);});
  // Plain-map distance between two join points, searched no further than `limit` (cached, bounded).
  const cache=new Map();
  const from=(c,limit)=>{let hit=cache.get(c.key);if(hit&&hit.limit>=limit){cache.delete(c.key);cache.set(c.key,hit);return hit.dist;}
    const dist=new Map(),heap=[],seed=(id,d)=>{if(d<=limit&&d<(dist.get(id)??Infinity)){dist.set(id,d);push(heap,[d,id]);}};
    if(c.seg){const g=c.seg;if(g.dir!==-1)seed(g.b,(1-c.t)*g.len);if(g.dir!==1)seed(g.a,c.t*g.len);}else seed(c.id,0);
    while(heap.length){const [d,n]=pop(heap);if(d>dist.get(n))continue;for(const [m,w] of fwd.get(n)||[])seed(m,d+w);}
    cache.set(c.key,{limit,dist});if(cache.size>CACHE)cache.delete(cache.keys().next().value);return dist;};
  const plain=(c1,c2,limit)=>{if(c1===c2)return 0;const dist=from(c1,limit);if(!c2.seg)return dist.get(c2.id)??Infinity;
    const g=c2.seg;let best=Infinity;
    if(g.dir!==-1)best=Math.min(best,(dist.get(g.a)??Infinity)+c2.t*g.len);
    if(g.dir!==1)best=Math.min(best,(dist.get(g.b)??Infinity)+(1-c2.t)*g.len);
    if(c1.seg===g){if(c2.t>=c1.t&&g.dir!==-1)best=Math.min(best,(c2.t-c1.t)*g.len);if(c2.t<=c1.t&&g.dir!==1)best=Math.min(best,(c1.t-c2.t)*g.len);}
    return best;};
  const ok=(c1,c2,D)=>{const lim=1.5*D+30;return plain(c1,c2,lim)<=lim&&plain(c2,c1,lim)<=lim;};
  // Joins reachable along the detected lines from j without passing another join in `active`, with distances.
  const neighbours=(j,active)=>{const dist=new Map([[j.id,0]]),heap=[[0,j.id]],out=[];
    while(heap.length){const [d,n]=pop(heap);if(d>dist.get(n))continue;if(n!==j.id&&active.has(n)){out.push([active.get(n),d]);continue;}
      for(const [m,w] of dadj.get(n)||[]){const nd=d+w;if(nd<(dist.get(m)??Infinity)){dist.set(m,nd);push(heap,[nd,m]);}}}
    return out;};
  const all=[...joins.values()];for(const j of all)j.to=j.cands[0];
  // Choose: each join takes the candidate that agrees with the most neighbouring joins' choices (it needs one).
  const near=new Map(all.map(j=>[j,neighbours(j,joins)]));
  for(let round=0;round<4;round++){let changed=false;
    for(const j of all){const nb=near.get(j).filter(([o])=>o.to);let to=null,fewest=Infinity;
      for(const c of j.cands){let good=0,bad=0;for(const [o,D] of nb)if(ok(c,o.to,D))good++;else bad++;if(good&&bad<fewest){fewest=bad;to=c;if(!bad)break;}}
      if(to!==j.to){j.to=to;changed=true;}}
    if(!changed)break;}
  // Check: drop the joins that disagree with the most neighbours until every neighbouring pair agrees.
  for(;;){const active=new Map(all.filter(j=>j.to).map(j=>[j.id,j])),bad=new Map();
    for(const j of active.values())for(const [o,D] of neighbours(j,active))if(!ok(j.to,o.to,D))bad.set(j,(bad.get(j)||0)+1);
    if(!bad.size)break;const worst=Math.max(...bad.values());for(const [j,v] of bad)if(v===worst)j.to=null;}
  // Connected sets of lines with at least two distinct join points are kept.
  const comp=new Map();let nc=0;
  for(const ids of lineIds){if(comp.has(ids[0]))continue;const stack=[ids[0]];comp.set(ids[0],nc);
    while(stack.length){const n=stack.pop();for(const [m] of dadj.get(n)||[])if(!comp.has(m)){comp.set(m,nc);stack.push(m);}}nc++;}
  const targets=new Map();for(const j of all)if(j.to){const k=comp.get(j.id);if(!targets.has(k))targets.set(k,new Set());targets.get(k).add(j.to);}
  const kept=k=>(targets.get(k)?.size||0)>=2;
  // Output: the lines, their joins (a join point under 1 m away is used directly), and OSM ways with new points.
  const out=[...elements],emitted=new Set(),split=new Map(),tags={highway:'footway',footway:'sidewalk','rc:detected':'yes',source:'AI-detected from SANDAG 2023 aerial imagery'};
  const alias=new Map();for(const j of all)if(j.to&&kept(comp.get(j.id))&&metres(j.p,j.to.p)<SAME)alias.set(j.id,j.to);
  const idOf=c=>{if(!c.seg)return c.id;if(c.nid==null){c.nid=next--;out.push({type:'node',id:c.nid,lat:c.p.lat,lon:c.p.lng});put(split,c.seg.w,c);}return c.nid;};
  lineIds.forEach((ids,i)=>{if(!kept(comp.get(ids[0])))return;
    const nodes=ids.map(id=>{const a=alias.get(id);if(a)return idOf(a);if(!emitted.has(id)){emitted.add(id);const p=dpos.get(id);out.push({type:'node',id,lat:p.lat,lon:p.lng});}return id;});
    out.push({type:'way',id:next--,nodes,tags});});
  for(const j of all)if(j.to&&kept(comp.get(j.id))&&!alias.has(j.id))out.push({type:'way',id:next--,nodes:[j.id,idOf(j.to)],tags});
  for(const [w,cuts] of split){const way=elements[w],nodes=[];
    way.nodes.forEach((id,i)=>{for(const c of cuts.filter(c=>c.seg.i===i).sort((x,y)=>x.t-y.t))nodes.push(c.nid);nodes.push(id);});out[w]={...way,nodes};}
  return out;}
const NONE=[];
export class DetectedSidewalks{
  constructor(file){this.file=file;this.sig='';this.lines=NONE;}
  // Re-read when the file changes (time, size or inode, so a same-time replacement counts); no file means no detected
  // sidewalks. A damaged or oversized file keeps the last good copy and is not re-read until it changes again.
  current(){let st;try{st=statSync(this.file);}catch{this.sig='';this.lines=NONE;return NONE;}
    const sig=`${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
    if(sig!==this.sig){this.sig=sig;try{if(st.size>64e6)throw Error(`${st.size} bytes is too large`);
        const lines=parseDetected(JSON.parse(readFileSync(this.file,'utf8')));this.lines=lines.length?lines:NONE;// one stable empty list, so routing's reuse check still matches
      }catch(e){console.warn('AI-detected sidewalks file not loaded; keeping the previous copy:',e?.message);}}
    return this.lines;}
  add(elements,bounds,structures){return addDetected(elements,this.current(),bounds,structures);}
}
