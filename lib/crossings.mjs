// Where a route goes under or over something: road and rail bridges, freeways, culverts and underpasses, from the
// OpenStreetMap data already downloaded for trail snapping. The 3D terrain is bare-earth lidar (bridge decks removed),
// so the satellite photo draped on it still shows the road on top of a trail that really passes beneath it; knowing
// the crossing lets the map draw that stretch as passing under, and lets the profile ignore road embankments.
import {distance} from './geo.mjs';
const RAIL=/^(rail|light_rail|narrow_gauge|subway|tram|preserved)$/,MAJOR=/^(motorway|trunk|motorway_link|trunk_link|primary|secondary)$/;
const FREEWAY=/^(motorway|trunk|motorway_link|trunk_link)$/,WATER=/^(stream|river|ditch|canal|drain|brook)$/;
const yes=v=>v!==undefined&&v!=='no';
const HALF={motorway:25,trunk:18,motorway_link:10,trunk_link:10,primary:12,secondary:10,rail:8};

// The structures worth keeping from a way's tags, with its geometry inlined (they are not part of the routing graph).
export function structure(tags={}){
  const road=tags.highway,rail=RAIL.test(tags.railway||'')?tags.railway:null,water=WATER.test(tags.waterway||'')?tags.waterway:null;
  const bridge=yes(tags.bridge)||(Number(tags.layer)>0&&!yes(tags.tunnel)),tunnel=yes(tags.tunnel)||tags.covered==='yes';
  const kind=rail?'rail':road?'road':water?'water':null;if(!kind)return null;
  if(kind==='water'&&tags.tunnel!=='culvert')return null;
  if(!bridge&&!tunnel&&!(kind==='rail'||MAJOR.test(road)))return null;
  const name=tags.ref&&MAJOR.test(road||'')?tags.ref.split(';')[0]+(tags.name?` (${tags.name})`:''):tags.name||tags.ref||(kind==='rail'?'Railway':kind==='water'?'Stream':FREEWAY.test(road)?'Freeway':'Road');
  return {kind,cls:rail?'rail':road||water,name,bridge,tunnel,walk:/^(path|footway|track|pedestrian|steps|bridleway|cycleway)$/.test(road||'')};
}
export function extractStructures(elements){
  const nodes=new Map();for(const e of elements)if(e.type==='node')nodes.set(e.id,e);
  const out=[];for(const w of elements){if(w.type!=='way')continue;const s=structure(w.tags);if(!s)continue;
    const coords=w.nodes.map(id=>nodes.get(id)).filter(Boolean).map(n=>[+n.lat.toFixed(6),+n.lon.toFixed(6)]);if(coords.length>1)out.push({id:w.id,...s,coords});}
  return out;
}

export function crossings(points,structures){
  if(!Array.isArray(points)||points.length<2||!structures?.length)return [];
  const lat0=points.reduce((s,p)=>s+p.lat,0)/points.length,kx=111320*Math.cos(lat0*Math.PI/180),ky=110540;
  const xy=(lat,lng)=>[lng*kx,lat*ky],P=points.map(p=>xy(p.lat,p.lng)),cum=[0];
  // Distances along the route use the same measure as the rest of the app, so stretches line up with the map and profile.
  for(let i=1;i<P.length;i++)cum.push(cum[i-1]+distance([points[i-1],points[i]]));
  // Structure segments on a ~100 m grid.
  const CELL=100,grid=new Map(),cellOf=v=>Math.floor(v/CELL);
  for(const s of structures){const C=s.coords.map(([a,b])=>xy(a,b));for(let k=1;k<C.length;k++){const sg={s,a:C[k-1],b:C[k]};
    const x0=cellOf(Math.min(sg.a[0],sg.b[0])-40),x1=cellOf(Math.max(sg.a[0],sg.b[0])+40),y0=cellOf(Math.min(sg.a[1],sg.b[1])-40),y1=cellOf(Math.max(sg.a[1],sg.b[1])+40);
    if((x1-x0+1)*(y1-y0+1)>4000)continue;// a straight segment tens of km long (rare in mapped roads) is skipped
    for(let gx=x0;gx<=x1;gx++)for(let gy=y0;gy<=y1;gy++){const key=gx+','+gy;if(!grid.has(key))grid.set(key,[]);grid.get(key).push(sg);}}}
  const near=(x,y)=>grid.get(cellOf(x)+','+cellOf(y))||[];
  const dist=(p,a,b)=>{const dx=b[0]-a[0],dy=b[1]-a[1],t=Math.max(0,Math.min(1,((p[0]-a[0])*dx+(p[1]-a[1])*dy)/(dx*dx+dy*dy||1)));return Math.hypot(p[0]-a[0]-t*dx,p[1]-a[1]-t*dy);};
  const hit=(p1,p2,p3,p4)=>{const d=(p2[0]-p1[0])*(p4[1]-p3[1])-(p2[1]-p1[1])*(p4[0]-p3[0]);if(!d)return null;const t=((p3[0]-p1[0])*(p4[1]-p3[1])-(p3[1]-p1[1])*(p4[0]-p3[0]))/d,u=((p3[0]-p1[0])*(p2[1]-p1[1])-(p3[1]-p1[1])*(p2[0]-p1[0]))/d;return t>=0&&t<=1&&u>=0&&u<=1?t:null;};
  // What else is mapped right at a crossing: the road's own bridge, a culvert, a pedestrian tunnel or a footbridge.
  const around=(p,pred)=>{let best=null,bd=35;for(const sg of near(p[0],p[1])){if(!pred(sg.s))continue;const d=dist(p,sg.a,sg.b);if(d<bd){bd=d;best=sg.s;}}return best;};
  // A route can only be ON a road it can walk (it shares that road's nodes); a shared node with a railway or freeway is a crossing.
  const walkableRoad=s=>s.kind==='road'&&!FREEWAY.test(s.cls);
  const parallel=(a,b,sg)=>{const ux=b[0]-a[0],uy=b[1]-a[1],vx=sg.b[0]-sg.a[0],vy=sg.b[1]-sg.a[1],n=Math.hypot(ux,uy)*Math.hypot(vx,vy);return n>0&&Math.abs(ux*vy-uy*vx)/n<.5;};
  const onVertex=(v,sg,t)=>(t<1e-6||t>1-1e-6)&&(Math.hypot(v[0]-sg.a[0],v[1]-sg.a[1])<.5||Math.hypot(v[0]-sg.b[0],v[1]-sg.b[1])<.5);
  const found=[];
  for(let i=1;i<P.length;i++){const a=P[i-1],b=P[i],seen=new Set();
    const cells=new Set();const n=Math.max(1,Math.ceil(Math.hypot(b[0]-a[0],b[1]-a[1])/CELL));for(let k=0;k<=n;k++){const x=a[0]+(b[0]-a[0])*k/n,y=a[1]+(b[1]-a[1])*k/n;cells.add(cellOf(x)+','+cellOf(y));}
    for(const key of cells)for(const sg of grid.get(key)||[]){if(seen.has(sg))continue;seen.add(sg);const s=sg.s;if(s.walk||s.kind==='water')continue;
      const t=hit(a,b,sg.a,sg.b);if(t===null)continue;
      // Walking on the structure itself (a snapped route along a road bridge shares its nodes) is not passing it.
      if((dist(a,sg.a,sg.b)<3&&dist(b,sg.a,sg.b)<3&&parallel(a,b,sg))||(walkableRoad(sg.s)&&onVertex(t<.5?a:b,sg,t)))continue;
      const p=[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t],along=cum[i-1]+t*(cum[i]-cum[i-1]);let kind,via,named=s;
      if(s.bridge){kind='under';via='bridge';}
      else if(s.tunnel){kind='over';via='tunnel';}
      else{const bridged=around(p,o=>o.bridge&&!o.walk&&o.kind!=='water'),passage=around(p,o=>o.tunnel&&(o.walk||o.kind==='water')),foot=around(p,o=>o.bridge&&o.walk);
        if(bridged){kind='under';via='bridge';named=bridged;}else if(passage){kind='under';via=passage.kind==='water'?'culvert':'underpass';}else if(foot){kind='over';via='footbridge';}
        else if(s.kind==='rail'||FREEWAY.test(s.cls)){kind='unknown';via=null;}else continue;}// an at-grade crossing of a smaller road is not a structure
      // The bridge's own deck near the crossing, so a map can draw the road over the trail passing beneath it.
      const deckOf=st=>{const C=st.coords.map(([la,ln])=>({ll:[la,ln],v:xy(la,ln)}));const keep=C.filter(c=>Math.hypot(c.v[0]-p[0],c.v[1]-p[1])<70).map(c=>c.ll);
        const mid=[+(p[1]/ky).toFixed(6),+(p[0]/kx).toFixed(6)];if(keep.length>1)return keep;const k=sg.s===st?sg:null;return k?[[+(k.a[1]/ky).toFixed(6),+(k.a[0]/kx).toFixed(6)],mid,[+(k.b[1]/ky).toFixed(6),+(k.b[0]/kx).toFixed(6)]]:null;};
      const deck=kind==='under'&&via==='bridge'?deckOf(named):null;
      found.push({kind,via,name:named.name,along,span:HALF[named.cls]||HALF[s.cls]||12,lat:p[1]/ky,lng:p[0]/kx,...(deck?{deck}:{})});}}
  // One entry per structure crossing (a divided freeway is two carriageways; tags differ along a road).
  found.sort((x,y)=>x.along-y.along);const out=[];
  for(const c of found){const prev=out.at(-1);if(prev&&c.along-prev.along<60&&(prev.name===c.name||prev.kind===c.kind)){prev.to=c.along;if(prev.kind==='unknown'&&c.kind!=='unknown')Object.assign(prev,{kind:c.kind,via:c.via,name:c.name});continue;}out.push({...c,to:c.along});}
  return out.map(({to,span,...c})=>({...c,lat:+c.lat.toFixed(6),lng:+c.lng.toFixed(6),along:Math.round(c.along),from:Math.max(0,Math.round(c.along-span)),to:Math.round(to+span)}));
}

// GPS drifts around underpasses and tunnels: a track can appear to cross a road beside the passage it really went
// through. For each crossing, find the mapped walkable way that passes the same road within 120 m (a path through a
// tunnel or under the bridge), and describe how to redraw that stretch of the track through it. Display only: the
// recorded track is never changed.
// `ways` are {coords:[[lat,lng]...], tunnel}: a passage is a tunnelled walkable way, or a walkable way crossing the road
// where the road is a bridge. Crossings already known to go over (a footbridge) are left alone.
export function passages(points,list,structures,ways){
  if(!list.length||!ways.length)return list;
  const lat0=points[0].lat,kx=111320*Math.cos(lat0*Math.PI/180),ky=110540,xy=(lat,lng)=>[lng*kx,lat*ky];
  const P=points.map(p=>xy(p.lat,p.lng)),cum=[0];for(let i=1;i<P.length;i++)cum.push(cum[i-1]+Math.hypot(P[i][0]-P[i-1][0],P[i][1]-P[i-1][1]));
  const cross=(p1,p2,p3,p4)=>{const d=(p2[0]-p1[0])*(p4[1]-p3[1])-(p2[1]-p1[1])*(p4[0]-p3[0]);if(!d)return null;const t=((p3[0]-p1[0])*(p4[1]-p3[1])-(p3[1]-p1[1])*(p4[0]-p3[0]))/d,u=((p3[0]-p1[0])*(p2[1]-p1[1])-(p3[1]-p1[1])*(p2[0]-p1[0]))/d;return t>=0&&t<=1&&u>=0&&u<=1?[p1[0]+t*(p2[0]-p1[0]),p1[1]+t*(p2[1]-p1[1])]:null;};
  const roads=structures.filter(s=>!s.walk&&s.kind!=='water').map(s=>({s,C:s.coords.map(([a,b])=>xy(a,b))}));
  const W=ways.map(w=>{const C=w.coords.map(([a,b])=>xy(a,b));let x0=Infinity,x1=-Infinity,y0=Infinity,y1=-Infinity;for(const [x,y] of C){x0=Math.min(x0,x);x1=Math.max(x1,x);y0=Math.min(y0,y);y1=Math.max(y1,y);}return {C,tunnel:!!w.tunnel,box:[x0,y0,x1,y1]};});
  return list.map(c=>{
    if(c.kind==='over')return c;
    const at=xy(c.lat,c.lng);
    // The road crossed here: the structure line passing closest to the crossing point.
    let road=null,bd=40;for(const r of roads)for(let k=1;k<r.C.length;k++){const a=r.C[k-1],b=r.C[k],dx=b[0]-a[0],dy=b[1]-a[1],t=Math.max(0,Math.min(1,((at[0]-a[0])*dx+(at[1]-a[1])*dy)/(dx*dx+dy*dy||1))),d=Math.hypot(at[0]-a[0]-t*dx,at[1]-a[1]-t*dy);if(d<bd){bd=d;road=r;}}
    if(!road)return c;
    // Walkable ways crossing that road within 120 m: the nearest is the passage.
    // Only ways within 150 m of the crossing are tested, and only road segments near it.
    const segs=[];for(let k=1;k<road.C.length;k++){const a=road.C[k-1],b=road.C[k];if(Math.min(a[0],b[0])-150<at[0]&&Math.max(a[0],b[0])+150>at[0]&&Math.min(a[1],b[1])-150<at[1]&&Math.max(a[1],b[1])+150>at[1])segs.push([a,b]);}
    const underBridge=!!road.s.bridge;let best=null,surface=false;
    for(const way of W){
      // The track follows a mapped path across the road right here (a level crossing): it is not drifted.
      if(!way.tunnel&&!underBridge){const [x0,y0,x1,y1]=way.box;if(x1<at[0]-15||x0>at[0]+15||y1<at[1]-15||y0>at[1]+15)continue;const w=way.C;for(let i=1;i<w.length&&!surface;i++)for(const [a,b] of segs){const x=cross(w[i-1],w[i],a,b);if(x&&Math.hypot(x[0]-at[0],x[1]-at[1])<10){surface=true;break;}}continue;}const [x0,y0,x1,y1]=way.box;if(x1<at[0]-150||x0>at[0]+150||y1<at[1]-150||y0>at[1]+150)continue;const w=way.C;
      for(let i=1;i<w.length;i++)for(const [a,b] of segs){const x=cross(w[i-1],w[i],a,b);if(!x)continue;const d=Math.hypot(x[0]-at[0],x[1]-at[1]);if(d<=120&&(!best||d<best.d))best={d,w,i,x};}}
    if(surface||!best||best.d<6)return c;// on a mapped crossing, already through the passage, or none mapped
    // 50 m of the passage either side of the road, from the track's side it approaches on.
    const w=best.w,walk=(i,dir,left)=>{const out=[];let p=best.x;for(let j=i;j>=0&&j<w.length&&left>0;j+=dir){const q=w[j],d=Math.hypot(q[0]-p[0],q[1]-p[1]);if(d>=left){const t=left/d;out.push([p[0]+(q[0]-p[0])*t,p[1]+(q[1]-p[1])*t]);break;}out.push(q);left-=d;p=q;}return out;};
    let path=[...walk(best.i-1,-1,50).reverse(),best.x,...walk(best.i,1,50)];
    // Join the track at its points nearest the two ends of the passage, within 250 m of the crossing along it.
    const near=q=>{let bi=-1,bd2=Infinity;for(let i=0;i<P.length;i++){if(Math.abs(cum[i]-c.along)>250)continue;const d=Math.hypot(P[i][0]-q[0],P[i][1]-q[1]);if(d<bd2){bd2=d;bi=i;}}return {i:bi,d:bd2};};
    let a=near(path[0]),b=near(path.at(-1));if(a.i>b.i){path.reverse();[a,b]=[b,a];}
    if(a.i<0||b.i<=a.i||a.d>90||b.d>90)return c;
    const ll=([x,y])=>[+(y/ky).toFixed(6),+(x/kx).toFixed(6)];
    return {...c,kind:'under',via:c.via==='bridge'?'bridge':'underpass',swap:{from:ll(P[a.i]),to:ll(P[b.i]),path:path.map(ll)}};
  });
}
