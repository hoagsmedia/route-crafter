// A named trail's lines for map search: the trail service's /trails answers boxes at most 0.35° on a side, so a trail's
// extent is read in tiles and the pieces carrying the trail's name are kept. Its ends (the two farthest apart among the
// points where a piece ends without meeting another piece) are where the trailhead badges go.
const SIDE=0.34,MAX_TILES=16,TOUCH=30;// metres: piece ends this close meet

export function routeQuery(params){
  const name=(params.get('name')||'').trim(),[s,w,n,e]=['s','w','n','e'].map(k=>Number(params.get(k)));
  if(!name||name.length>120||/[<>]/.test(name)||![s,w,n,e].every(Number.isFinite)||!(s<n&&w<e)||s<-90||n>90||w<-180||e>180)
    throw Object.assign(Error('Give a trail name and its extent.'),{status:400});
  const tiles=boxTiles({s,w,n,e});
  if(!tiles)throw Object.assign(Error('That trail is too long to draw.'),{status:413});
  return {name,s,w,n,e,tiles};
}

export function boxTiles({s,w,n,e},side=SIDE,max=MAX_TILES){
  const rows=Math.max(1,Math.ceil((n-s)/side)),cols=Math.max(1,Math.ceil((e-w)/side));
  if(rows*cols>max)return null;
  const tiles=[],dy=(n-s)/rows,dx=(e-w)/cols;
  for(let r=0;r<rows;r++)for(let c=0;c<cols;c++)tiles.push({s:s+r*dy,w:w+c*dx,n:r===rows-1?n:s+(r+1)*dy,e:c===cols-1?e:w+(c+1)*dx});
  return tiles;
}

const fold=s=>String(s||'').normalize('NFKD').replace(/[̀-ͯ]/g,'').toLowerCase().replace(/\s+/g,' ').trim();
const metres=([x1,y1],[x2,y2])=>Math.hypot((x2-x1)*111320*Math.cos((y1+y2)/2*Math.PI/180),(y2-y1)*110540);

// `collections`: GeoJSON FeatureCollections (one per tile; a piece crossing tiles comes back in each, once by id).
export function trailRoute(collections,name){
  const want=fold(name),seen=new Set(),lines=[],others=[];
  for(const fc of collections)for(const f of fc?.features||[]){
    if(f?.geometry?.type!=='LineString')continue;
    const key=f.id??JSON.stringify(f.geometry.coordinates.slice(0,2));if(seen.has(key))continue;seen.add(key);
    const coords=f.geometry.coordinates.filter(p=>Array.isArray(p)&&Number.isFinite(p[0])&&Number.isFinite(p[1])).map(([x,y])=>[+x.toFixed(6),+y.toFixed(6)]);
    if(coords.length>1)(fold(f.properties?.name)===want?lines:others).push(coords);
  }
  // Other trails near this one (within about a kilometre): where the named pieces break (the trail runs on a section the
  // map names after another trail), the path follows them rather than cutting straight across.
  const near=new Set(),cellOf=([x,y])=>`${Math.floor(x*100)},${Math.floor(y*100)}`;
  for(const l of lines)for(const [x,y] of l){const cx=Math.floor(x*100),cy=Math.floor(y*100);for(let dx=-1;dx<=1;dx++)for(let dy=-1;dy<=1;dy++)near.add(`${cx+dx},${cy+dy}`);}
  const nearby=others.filter(l=>l.some(p=>near.has(cellOf(p))));
  // A loose end: a piece's end that no other piece reaches (by its end or anywhere along it).
  const loose=[];
  lines.forEach((line,i)=>{for(const end of [line[0],line.at(-1)]){
    const joined=lines.some((other,j)=>j!==i&&other.some(p=>metres(p,end)<TOUCH))||(line.length>2&&metres(line[0],line.at(-1))<TOUCH);
    if(!joined)loose.push(end);}});
  let ends=[];
  for(let i=0;i<loose.length;i++)for(let j=i+1;j<loose.length;j++){const d=metres(loose[i],loose[j]);if(!ends.length||d>ends.d){ends=[loose[i],loose[j]];ends.d=d;}}
  if(!ends.length&&loose.length)ends=[loose[0]];
  const path=ends.length===2?trailPath(lines,ends[0],ends[1],nearby):null;
  // `gaps`: indexes i in path where the step from i-1 to i crosses a mapping gap (not trail).
  return {lines,ends:ends.map(([lng,lat])=>({lat,lng})),...(path?{path:[...path],gaps:path.gaps}:{})};
}

// One walkable line from one end to the other, for "Edit a copy": the shortest way through the trail's pieces, which
// meet where their points come within TOUCH of each other (ends or mid-piece junctions). `others`: nearby trails with
// other names, walked where the named pieces break, at OTHER times their length so the named trail is preferred. Only
// where no trail joins them is a gap crossed straight (up to GAP, at GAP_COST times its length). Null when none.
const GAP=1500,OTHER=2,GAP_COST=10;
export function trailPath(lines,from,to,others=[]){
  const named=lines.length;lines=[...lines,...others];
  const pts=[],edges=[];const link=(a,b,w,gap=false)=>{(edges[a]||=[]).push([b,w,gap]);(edges[b]||=[]).push([a,w,gap]);};
  const first=[],last=[];
  lines.forEach((line,j)=>{const base=pts.length,k=j<named?1:OTHER;first.push(base);for(let i=0;i<line.length;i++){pts.push(line[i]);if(i)link(base+i-1,base+i,metres(line[i-1],line[i])*k);}last.push(pts.length-1);});
  const namedEnd=named?last[named-1]:-1;
  // Junctions: points of different pieces within TOUCH, found through a grid of ~TOUCH cells.
  const cell=p=>`${Math.floor(p[0]*3000)},${Math.floor(p[1]*3000)}`,grid=new Map();
  pts.forEach((p,i)=>{const k=cell(p);if(!grid.has(k))grid.set(k,[]);grid.get(k).push(i);});
  const pieceOf=new Int32Array(pts.length);first.forEach((b,j)=>{for(let i=b;i<=last[j];i++)pieceOf[i]=j;});
  pts.forEach((p,i)=>{const x=Math.floor(p[0]*3000),y=Math.floor(p[1]*3000);
    for(let dx=-1;dx<=1;dx++)for(let dy=-1;dy<=1;dy++)for(const j of grid.get(`${x+dx},${y+dy}`)||[]){
      if(j<=i||pieceOf[j]===pieceOf[i])continue;const d=metres(p,pts[j]);if(d<TOUCH)link(i,j,d);}});
  // Gaps (between the named pieces only): a piece's end to the nearest point of each other piece within GAP.
  const ends=[...first.slice(0,named),...last.slice(0,named)];
  for(const e of ends)for(let j=0;j<named;j++){if(pieceOf[e]===j)continue;let best=-1,bd=GAP;
    for(let i=first[j];i<=last[j];i++){const d=metres(pts[e],pts[i]);if(d<bd){bd=d;best=i;}}
    if(best>=0&&bd>=TOUCH)link(e,best,bd*GAP_COST,true);}
  const nearest=q=>{let best=-1,bd=Infinity;for(let i=0;i<=namedEnd;i++){const d=metres(pts[i],q);if(d<bd){bd=d;best=i;}}return best;};
  const s=nearest(from),t=nearest(to);if(s<0||t<0||s===t)return null;
  // Dijkstra with a binary heap.
  const dist=new Float64Array(pts.length).fill(Infinity),prev=new Int32Array(pts.length).fill(-1),viaGap=new Uint8Array(pts.length),heap=[[0,s]];dist[s]=0;
  const push=x=>{heap.push(x);let i=heap.length-1;while(i){const p=(i-1)>>1;if(heap[p][0]<=heap[i][0])break;[heap[p],heap[i]]=[heap[i],heap[p]];i=p;}};
  const pop=()=>{const top=heap[0],end=heap.pop();if(heap.length){heap[0]=end;let i=0;for(;;){const l=2*i+1,r=l+1;let m=i;if(l<heap.length&&heap[l][0]<heap[m][0])m=l;if(r<heap.length&&heap[r][0]<heap[m][0])m=r;if(m===i)break;[heap[m],heap[i]]=[heap[i],heap[m]];i=m;}}return top;};
  while(heap.length){const [d,u]=pop();if(d>dist[u])continue;if(u===t)break;for(const [v,w,gap] of edges[u]||[]){const nd=d+w;if(nd<dist[v]){dist[v]=nd;prev[v]=u;viaGap[v]=gap?1:0;push([nd,v]);}}}
  if(!Number.isFinite(dist[t]))return null;
  // Walked back from the far end: a gap marks the point it arrives at (in walking order, the step into that point).
  const back=[],gapAfter=[];for(let u=t;u!==-1;u=prev[u]){const p=pts[u];if(!back.length||metres(back.at(-1),p)>0.5){back.push(p);gapAfter.push(false);}if(viaGap[u])gapAfter[gapAfter.length-1]=true;}
  const path=back.reverse(),n=path.length;path.gaps=gapAfter.map((g,i)=>g?n-1-i:-1).filter(i=>i>=1).sort((a,b)=>a-b);
  return path;
}
