// Pure route-editing helpers shared by the planner and its Node tests.
// A route is anchors (user-placed points) joined by legs; each leg is either
// trail-snapped ('snap') or drawn by hand ('point').

export function routingOf(value){
  if(value.routing)return structuredClone(value.routing);
  const points=structuredClone(value.points);
  // Large imported tracks keep every recorded point in one hand-drawn leg.
  if(points.length>500)return {anchors:[points[0],points.at(-1)],legs:[{mode:'point',points}]};
  return {anchors:points,legs:points.slice(1).map((p,i)=>({mode:'point',points:[points[i],p]}))};
}

// Reading an import's editable legs must not change its saved document or clone a long GPX on every repaint.
const imported=new WeakMap();
export function displayedRouting(doc){
  if(doc.routing)return doc.routing;
  if(!imported.has(doc.points))imported.set(doc.points,routingOf(doc));
  return imported.get(doc.points);
}
// Both ends of a closed line share the start marker. Keep the selected legs tied to their anchors across redraws.
export function adjacentLegs(index,count,closed){
  return [...new Set([index===0&&closed?count-1:index-1,index])].filter(i=>i>=0&&i<count);
}
export function legSelection(routing,legs){
  const refs=legs.map(i=>[routing.legs[i],routing.anchors[i]]);
  return {routing,legs,current:r=>r===routing&&legs.every((i,n)=>r.legs[i]===refs[n][0]&&r.anchors[i]===refs[n][1])};
}
// Trim selected ends. An interior run keeps both boundary anchors and gets a new leg in
// the first removed leg's mode. Surviving legs keep their geometry and trail markings.
export function deleteLegs(routing,indices){
  const removed=new Set(indices),anchors=[],legs=[],reconnect=[];
  for(let i=0;i<routing.legs.length;){
    const start=i;
    if(removed.has(i)){
      while(i<routing.legs.length&&removed.has(i))i++;
      if(start===0||i===routing.legs.length)continue;
      reconnect.push(legs.length);
      legs.push({mode:routing.legs[start].mode,points:[routing.anchors[start],routing.anchors[i]]});
    }else{
      if(!anchors.length)anchors.push(routing.anchors[i]);
      legs.push(routing.legs[i++]);
    }
    anchors.push(routing.anchors[i]);
  }
  routing.anchors=anchors.length?anchors:routing.anchors.slice(0,1);
  routing.legs=legs;
  return reconnect;
}
// True when deleting these legs would only rebuild them: every run is a single leg inside the route,
// whose two boundary anchors are kept. Delete is hidden then; Snap/Straight line reroute it instead.
export function deleteKeepsShape(routing,indices){
  const set=new Set(indices),last=routing.legs.length-1;
  return indices.length>0&&indices.every(i=>i>0&&i<last&&!set.has(i-1)&&!set.has(i+1));
}
export function flatten(routing){
  return routing.legs.length?routing.legs.flatMap((l,i)=>i?l.points.slice(1):l.points):routing.anchors.slice();
}
// A way out longer than this is too long to double (a route has at most 100,000 points): it stays one way.
export const ONE_WAY_LIMIT=50000;
// Out & back: you draw the way out; the stored path (distance, time, profile, export, Navigate, iPhone) also comes back.
export const outAndBackPath=routing=>{const out=flatten(routing);return out.length>1?[...out,...out.slice(0,-1).reverse()]:out;};
// The full path a routed route walks: its legs, and the way back too for an out & back.
export const routePath=(routing,outAndBack=false)=>outAndBack?outAndBackPath(routing):flatten(routing);

// A waypoint's own id, kept through renames and moves, so two people's edits to it merge as edits to one waypoint.
// (Waypoints made before ids have none; they merge by exact place and name.)
export const waypointId=()=>'w'+crypto.randomUUID().replaceAll('-','').slice(0,16);
// ---- Own lines in a route planned together. While you work on your own line, the editor's route IS that line: it is
// swapped into doc.routing and doc.points (the route's own kept in doc._main), so every drawing tool works on it
// unchanged. canonical() gives the route as stored; unswap()/swapIn() go between the two. ----
export function canonical(d){const c={...d};if(!d._editing)return c;
  c.lines=(d.lines||[]).map(l=>l.id===d._editing?{...l,routing:structuredClone(d.routing||{anchors:[],legs:[]})}:l);
  c.routing=d._main?.routing;c.points=d._main?.points||[];if(c.routing===undefined)delete c.routing;
  // Out & back is the route's: set aside with it while a line is swapped in.
  if(d._main?.outAndBack)c.outAndBack=true;else delete c.outAndBack;delete c._editing;delete c._main;return c;}
export function unswap(d){if(!d._editing)return null;const id=d._editing,c=canonical(d);for(const k of ['lines','routing','points','outAndBack'])if(c[k]===undefined)delete d[k];else d[k]=c[k];delete d._editing;delete d._main;return id;}
export function swapIn(d,id){const line=(d.lines||[]).find(l=>l.id===id);if(!line)return false;
  d._main={routing:d.routing,points:d.points,...(d.outAndBack?{outAndBack:true}:{})};delete d.outAndBack;d._editing=id;d.routing=structuredClone(line.routing);d.points=flatten(d.routing);return true;}
// What an edit being calculated works on: this route, and on it the route itself or one own line. An answer that
// arrives after you switched (left planning, went back to the route, another version came in) belongs to nothing now.
export const editTarget=d=>({d,line:d._editing||null,routing:d.routing});
export const stillTarget=(t,d)=>t.d===d&&t.line===(d._editing||null)&&t.routing===d.routing;
// Fields that describe where a shared route comes from; never part of what is saved, or of a copy of your own.
export const SHARED_FIELDS=['sharedBy','sharedByName','grantId','canEdit','canSuggest','proposal','kind','editedBy','editedByName'];
export const unshare=d=>{for(const k of SHARED_FIELDS)delete d[k];return d;};
// Your edits kept as a copy of your own: the route, and your own lines (drawn but not yet joined) with it; never other
// people's lines.
export const ownCopyLines=(d,login)=>(d.lines||[]).filter(l=>l.by===login||l.routing.legs.some(g=>g.by===login)).map(({id,routing})=>({id,by:login,routing}));

// Recalculate the given legs. Snapped legs ask `snap`; hand-drawn legs keep
// their interior points (an imported track must never collapse to a straight
// line) and only follow their moved endpoints.
//
// Snapping is lenient about where you tap: within `tolerance` metres of a mapped
// path the point moves onto it; farther away (an unofficial trail you can see on
// satellite) the route follows the mapped trail as far as it helps, then goes
// straight to exactly where you tapped. Those straight parts are recorded in
// `leg.offTrail` (index ranges into leg.points) so they are drawn dashed and
// reported, never hidden. If no mapped path is near at all, the leg is a dashed
// straight line, again reported. Any other routing failure (disconnected paths,
// no connection) throws, so the caller keeps the previous route.
// pinned: anchor indices placed deliberately (a dragged point, a dragged line's new point). They stay exactly where they
// were dropped, even right beside a mapped path: the route follows the trail as far as it helps, then joins them.
// insist: leg indices you asked to follow the trail (Snap to trail on a segment). They follow it even where it is much
// longer than going straight (switchbacks down a canyon wall); only the gaps from your points to the trail stay straight.
export async function calculate(candidate,indices,snap,onStale,{tolerance=20,onOffTrail,pinned=new Set(),water,insist=new Set()}={}){
  for(const i of indices){
    const leg=candidate.legs[i];if(!leg)continue;
    const a=candidate.anchors[i],b=candidate.anchors[i+1];
    if(leg.mode==='snap'){
      let result;
      try{result=await snap(a,b);}
      catch(e){
        if(!/No walkable path within/.test(e.message||''))throw e;
        // A straight line follows no trail: drop the names it had when it was snapped, or the route keeps an old name.
        leg.points=[{...a},{...b}];leg.offTrail=[[0,1]];delete leg.rough;delete leg.trails;delete leg.peaks;onOffTrail?.({leg:i,meters:metres(a,b),none:true});continue;
      }
      const pts=result.points.map(p=>({lat:p.lat,lng:p.lng})),ranges=[];
      const leadOff=metres(a,pts[0]),tailOff=metres(b,pts.at(-1));
      // Both taps on an unmapped trail: don't detour out to the mapped trail and back. If following
      // the mapped trail is much longer than going straight, go straight (dashed, reported).
      const straight=metres(a,b),viaTrail=(leadOff>tolerance?leadOff:0)+pathLength(pts)+(tailOff>tolerance?tailOff:0);
      if(!insist.has(i)&&(leadOff>tolerance||tailOff>tolerance)&&viaTrail>1.5*straight+30){leg.points=[{...a},{...b}];leg.offTrail=[[0,1]];delete leg.rough;delete leg.trails;delete leg.peaks;onOffTrail?.({leg:i,meters:straight,unmapped:true});if(result.stale)onStale?.();continue;}
      const lead=leadOff>tolerance||pinned.has(i)&&leadOff>.5;if(lead)pts.unshift({...a});
      if(tailOff>tolerance)pts.push({...b});else if(pinned.has(i+1)&&tailOff>.5)pts.push({...b});
      if(leadOff>tolerance)ranges.push([0,1]);
      if(tailOff>tolerance)ranges.push([pts.length-2,pts.length-1]);
      leg.points=pts;
      // Unmaintained or rough stretches (routing.js), shifted past a straight start added above.
      if(result.rough?.length)leg.rough=result.rough.map(([s,e])=>[s+(lead?1:0),e+(lead?1:0)]);else delete leg.rough;
      if(result.trails?.length)leg.trails=result.trails;else delete leg.trails;
      if(result.peaks?.length)leg.peaks=result.peaks;else delete leg.peaks;
      if(ranges.length){leg.offTrail=ranges;onOffTrail?.({leg:i,meters:(leadOff>tolerance?leadOff:0)+(tailOff>tolerance?tailOff:0)});}else delete leg.offTrail;
      // Close taps move onto the trail; far taps and pinned points stay exactly where you put them.
      candidate.anchors[i]=leadOff>tolerance||pinned.has(i)?{...a}:{...pts[0]};
      candidate.anchors[i+1]=tailOff>tolerance||pinned.has(i+1)?{...b}:{...pts.at(-1)};
      if(result.stale)onStale?.();
    }else{delete leg.offTrail;delete leg.rough;delete leg.trails;delete leg.peaks;if(!Array.isArray(leg.points)||leg.points.length<2)leg.points=[a,b];}
  }
  // At most 60 km between neighbouring points (the server refuses more): a straight line across a continent is no hike.
  // Straight legs only: a recorded or imported track's own points (and their GPS gaps) are not checked.
  for(const i of indices){const pts=candidate.legs[i]?.points||[];if(pts.length===2&&metres(pts[0],pts[1])>60000)throw Error('Route points can be at most 60 km apart. Add a point between.');}
  if(water)await checkWater(candidate,indices,water);
  for(let i=0;i<candidate.legs.length;i++){
    const points=candidate.legs[i].points;
    for(const [j,anchor] of [[0,candidate.anchors[i]],[points.length-1,candidate.anchors[i+1]]]){
      if(points[j].lat!==anchor.lat||points[j].lng!==anchor.lng)points[j]={...anchor};
    }
  }
  return candidate;
}

// An end point goes with its leg. A middle point joins its neighbours; only a snapped join needs recalculation.
export function removeAnchor(routing,i){
  const n=routing.anchors.length;if(!Number.isInteger(i)||i<0||i>=n)return [];
  if(n===1){routing.anchors=[];routing.legs=[];return [];}
  if(i===0){routing.anchors.shift();routing.legs.shift();return [];}
  if(i===n-1){routing.anchors.pop();routing.legs.pop();return [];}
  const first=routing.legs[i-1],second=routing.legs[i];
  // A traced leg has no walking graph to recover its bends from.
  const traced=[first,second].some(l=>l.mode==='point'&&l.points.length>2);
  const mode=traced?'point':first.mode,join=mode==='point'&&(first.points.length>2||second.points.length>2);
  const merged={mode,points:join?first.points.concat(second.points.slice(1)):[routing.anchors[i-1],routing.anchors[i+1]]};
  if(join){const shift=first.points.length-1,moved=k=>[...(first[k]||[]),...(second[k]||[]).map(([a,b])=>[a+shift,b+shift])];for(const k of ['offTrail','rough']){const r=moved(k);if(r.length)merged[k]=r;}}
  routing.anchors.splice(i,1);routing.legs.splice(i-1,2,merged);
  return mode==='snap'?[i-1]:[];
}

// An editable copy of a mapped trail ([lat,lng] points in order) with as few points to move as is useful: at most about
// `most` legs, each at least `least` metres (evenly spread), joined by trail-snapped legs that keep the trail's own
// geometry, so moving one point re-routes only its two legs; dragging a line adds a point where you want one.
// `gaps`: indexes i where the step from i-1 to i crosses a stretch the map leaves out: its own hand-drawn ('point') leg,
// shown as drawn, never passed off as trail.
export function routingFromTrail(points,{gaps=[],most=6,least=5000}={}){
  const pts=points.map(p=>({lat:p.lat,lng:p.lng}));if(pts.length<2)return null;
  const gap=new Set(gaps);let total=0;for(let i=1;i<pts.length;i++)if(!gap.has(i))total+=metres(pts[i-1],pts[i]);
  const spacing=total/Math.max(1,Math.min(most,Math.floor(total/least)));
  const anchors=[pts[0]],legs=[];let start=0,run=0;
  const close=(end,mode)=>{legs.push({mode,points:pts.slice(start,end+1)});anchors.push(pts[end]);start=end;run=0;};
  for(let i=1;i<pts.length;i++){
    if(gap.has(i)){if(i-1>start)close(i-1,'snap');close(i,'point');continue;}
    run+=metres(pts[i-1],pts[i]);if(run>=spacing*.999&&i<pts.length-1)close(i,'snap');}
  if(start<pts.length-1)close(pts.length-1,'snap');
  return {anchors,legs};
}

export function splitLeg(routing,i,p){
  const leg=routing.legs[i];if(!leg)return routing;
  const pts=leg.points||[],point={lat:p.lat,lng:p.lng};
  let k=0,best=Infinity;pts.forEach((q,j)=>{const d=metres(q,point);if(d<best){best=d;k=j;}});
  k=Math.min(Math.max(k,1),Math.max(1,pts.length-2));
  const first=pts.length>2?pts.slice(0,k+1):[],second=pts.length>2?pts.slice(k):[];
  if(first.length)first[first.length-1]=point;if(second.length)second[0]=point;
  routing.anchors.splice(i+1,0,point);
  routing.legs.splice(i,1,{mode:leg.mode,points:first},{mode:leg.mode,points:second});
  return routing;
}

// Insert between the nearest segment's endpoints. A traced bend on either side stays in the route.
export function insertRoutePoint(routing,p){
  const scale=Math.cos(p.lat*Math.PI/180),lngDelta=(a,b)=>((a-b+540)%360)-180;
  let best=Infinity,leg=-1,cut=0;
  routing.legs.forEach(({points},i)=>{for(let j=1;j<points.length;j++){
    const a=points[j-1],b=points[j],x=lngDelta(a.lng,p.lng)*scale,y=a.lat-p.lat;
    const dx=lngDelta(b.lng,a.lng)*scale,dy=b.lat-a.lat,len=dx*dx+dy*dy;
    const t=len?Math.max(0,Math.min(1,-(x*dx+y*dy)/len)):0,d=(x+t*dx)**2+(y+t*dy)**2;
    if(d<best){best=d;leg=i;cut=j;}
  }});
  if(leg<0)return leg;
  const {mode,points}=routing.legs[leg],point={lat:p.lat,lng:p.lng};
  routing.anchors.splice(leg+1,0,point);
  routing.legs.splice(leg,1,{mode,points:[...points.slice(0,cut),point]},{mode,points:[point,...points.slice(cut)]});
  return leg;
}

// Waypoints you dropped that the route does not reach yet, lying roughly on the way from `a` to the tapped point `b`:
// the new leg goes through them, nearest first, so waypoints guide the route rather than only the shortest way.
// Left alone: a waypoint already on the route (within `near` metres of any of `paths`), one at either end, and one far
// out of the way (a detour over twice the direct distance, or over 3 km more, whichever allows more).
// Which: ahead of `a` (never behind where you are), at most 60% of the tap's length off the straight line (at least
// 150 m allowed) and not far past the tap: a trail swings out and back in the mountains, so a waypoint need not lie
// between the ends. Never one marked `guide:false` (its route point was removed on purpose), one already on any of
// `paths`, one at either end, or a second at the same spot.
// Order: the shortest chain from `a` through them to `b` (no zigzag); a chain over max(2× direct, direct + 3 km) drops
// the waypoint farthest off the line until it fits.
export function viaWaypoints(paths,checkpoints,a,b,{near=30,max=7}={}){
  const direct=metres(a,b);if(direct<near)return [];
  const k=Math.cos(a.lat*Math.PI/180),dx=(b.lng-a.lng)*k,dy=b.lat-a.lat,L2=dx*dx+dy*dy;
  const along=w=>((w.lng-a.lng)*k*dx+(w.lat-a.lat)*dy)/L2,off=w=>{const t=along(w);return metres(w,{lat:a.lat+dy*t,lng:a.lng+(b.lng-a.lng)*t});};
  const onPath=w=>paths.some(path=>path.some((p,i)=>i&&segmentMetres(w,path[i-1],p)<near||path.length===1&&metres(p,w)<near));
  let picked=[];
  for(const w of checkpoints||[]){const t=along(w);
    if(w.guide===false||t<=0||t>1.3||metres(w,a)<near||metres(w,b)<near||off(w)>Math.max(150,.6*direct)||picked.some(p=>metres(p,w)<near)||onPath(w))continue;
    picked.push(w);}
  picked=picked.sort((x,y)=>off(x)-off(y)).slice(0,max);
  const limit=Math.max(direct*2,direct+3000);
  for(;;){const order=shortestChain(a,picked,b);if(!picked.length||pathLength([a,...order,b])<=limit)return order.map(w=>({lat:w.lat,lng:w.lng}));picked.pop();}
}
// The order of a few stops that makes the shortest walk from a to b (every order, at most 7! = 5040 of them).
function shortestChain(a,list,b){let best=list,bestM=pathLength([a,...list,b]);
  const walk=(done,left)=>{if(!left.length){const m=pathLength([a,...done,b]);if(m<bestM){bestM=m;best=done;}return;}
    for(let i=0;i<left.length;i++)walk([...done,left[i]],[...left.slice(0,i),...left.slice(i+1)]);};
  walk([],list);return best;}
// Metres from p to the segment a–b (flat at hiking scale).
function segmentMetres(p,a,b){const k=Math.cos(p.lat*Math.PI/180),dx=(b.lng-a.lng)*k,dy=b.lat-a.lat,len=dx*dx+dy*dy;
  const t=len?Math.max(0,Math.min(1,((p.lng-a.lng)*k*dx+(p.lat-a.lat)*dy)/len)):0;return metres(p,{lat:a.lat+dy*t,lng:a.lng+(b.lng-a.lng)*t});}
export const pathLength=pts=>pts.reduce((n,p,i)=>i?n+metres(pts[i-1],p):0,0);
// Ground distance in metres (equirectangular; ample at hiking scale).
export function metres(a,b){const r=Math.PI/180,x=(b.lng-a.lng)*r*Math.cos((a.lat+b.lat)/2*r),y=(b.lat-a.lat)*r;return Math.hypot(x,y)*6371000;}

// Snapshots for undo: everything an edit can change, nothing server-owned.
export const editableState=doc=>structuredClone({points:doc.points,checkpoints:doc.checkpoints,routing:doc.routing,outAndBack:!!doc.outAndBack,trip:doc.trip??null,startTime:doc.startTime??null,entryDate:doc.entryDate??null,permitEntry:doc.permitEntry??null});

// Fields a user can change; used to tell whether a draft differs from its saved copy.
const editableKeys=['name','notes','folder','color','weight','dashed','outAndBack','trip','entryDate','permitEntry','startTime','checkpoints','points','routing','lines'];
const defaults={notes:'',folder:'',color:'#274e3c',weight:4,dashed:false,outAndBack:false,trip:'',entryDate:'',permitEntry:'',startTime:''};
const plain=points=>points?.map(p=>({lat:p.lat,lng:p.lng}));
const comparable=(value,key)=>key in defaults?value??defaults[key]:key==='points'?plain(value):key==='routing'?value&&{anchors:plain(value.anchors),legs:value.legs.map(l=>({mode:l.mode,points:plain(l.points),...(l.offTrail?{offTrail:l.offTrail}:{})}))}
  // Planning lines: by shape (who drew them is the server's to record).
  :key==='checkpoints'?(value||[]).map(p=>[p.id,p.lat,p.lng,p.name,p.targetTime,p.guide!==false])
  :key==='lines'?(value||[]).map(l=>({id:l.id,routing:comparable(l.routing,'routing')})):value;
// A name from what a route or hike goes through. Summits lead (the highest first, "Half Dome via Mist Trail");
// otherwise the one or two longest named trails, plus Loop or Out & Back. Empty when nothing named is passed.
// Where an outing was headed: the place you lingered (3+ minutes within ~40 m, or a pause) farthest from the start,
// else the end of a one-way walk, else an out & back's turnaround. Null when nothing stands out (a loop walked
// without stopping). Points may carry ISO `time`s; without times only the end or the turnaround can be found.
export function destinationOf(points,{outAndBack=false}={}){
  const pts=points.filter(p=>Number.isFinite(p.lat)&&Number.isFinite(p.lng));if(pts.length<2)return null;
  const start=pts[0],end=pts.at(-1),t=p=>Date.parse(p.time),stays=[];
  for(let i=0;i<pts.length;){let j=i;while(j+1<pts.length&&metres(pts[i],pts[j+1])<=40)j++;
    const dwell=t(pts[j])-t(pts[i]),gap=j+1<pts.length?t(pts[j+1])-t(pts[j]):0;
    // A long stay in one spot, or a pause after which you were still nearby (you went in, then came back out).
    if(dwell>=180000||(gap>=180000&&metres(pts[j],pts[j+1])<=60)){const run=pts.slice(i,j+1);stays.push({lat:run.reduce((n,p)=>n+p.lat,0)/run.length,lng:run.reduce((n,p)=>n+p.lng,0)/run.length});}
    i=j+1;}
  const far=stays.filter(p=>metres(start,p)>=150).sort((a,b)=>metres(start,b)-metres(start,a))[0];if(far)return far;
  if(outAndBack&&pts.length>=3)return pts[Math.floor((pts.length-1)/2)];
  if(metres(start,end)>=300)return end;
  if(routeShape(pts)==='loop')return null;
  return pts.reduce((a,b)=>metres(start,b)>metres(start,a)?b:a);
}
export function composeName({trails=[],peaks=[],loop=false,outAndBack=false,place=null,length=0}){
  const by=new Map();for(const t of trails)by.set(t.name,(by.get(t.name)||0)+t.m);
  const total=[...by.values()].reduce((n,m)=>n+m,0);
  const top=[...by].sort((a,b)=>b[1]-a[1]).filter(([,m],i)=>i===0||m>=total*.2).slice(0,2).map(([n])=>n);
  const summits=[...new Map(peaks.map(p=>[p.name,p])).values()].sort((a,b)=>(b.ele??-1)-(a.ele??-1)).slice(0,2).map(p=>p.name);
  // A trail named after the summit (Half Dome Trail) adds nothing: Half Dome, not Half Dome via Half Dome Trail.
  if(summits.length){const via=top.find(t=>!summits.some(s=>t.includes(s)));return (summits.join(' & ')+(via?` via ${via}`:'')).slice(0,120);}
  // Summits first; then the place you went to (a café, a shop): Walk to Sandwich Shop. Long outings are hikes.
  if(place?.name)return `${length>10000?'Hike':'Walk'} to ${place.name}`.slice(0,120);
  if(!top.length)return '';
  return (top.join(' & ')+(outAndBack?' Out & Back':loop?' Loop':'')).slice(0,120);
}
// Points every ~step metres along a path, each with how far along it lies.
function resample(pts,step=20){const out=[{...pts[0],along:0}];let along=0,next=step;
  for(let i=1;i<pts.length;i++){const a=pts[i-1],b=pts[i],d=metres(a,b);while(d>0&&next<=along+d){const t=(next-along)/d;out.push({lat:a.lat+(b.lat-a.lat)*t,lng:a.lng+(b.lng-a.lng)*t,along:next});next+=step;}along+=d;}
  if(out.length>1500){const k=Math.ceil(out.length/1500);return out.filter((_,i)=>i%k===0);}return out;}
/** Share (0–1) of a path that runs over another part of itself: an out & back is nearly all, a Q-shaped loop only its stem. */
export function retraceShare(pts){const s=resample(pts);if(s.length<4)return 0;let hit=0;
  for(const p of s)if(s.some(q=>Math.abs(q.along-p.along)>80&&metres(p,q)<20))hit++;return hit/s.length;}
/** Share (0–1) of path `a` that lies within `m` metres of path `b`. */
export function nearShare(a,b,m=25){const s=resample(a),t=resample(b,10);if(!s.length||!t.length)return 0;return s.filter(p=>t.some(q=>metres(p,q)<m)).length/s.length;}
/** loop, outAndBack or oneWay. Ending where it started makes a loop, unless most of it retraces itself (an out & back);
 *  a loop with a short out-and-back stem (Q-shaped) is still a loop. */
export function routeShape(pts){if(pts.length<3||pathLength(pts)<=500||metres(pts[0],pts.at(-1))>=150)return 'oneWay';return retraceShare(pts)>=.7?'outAndBack':'loop';}
// A name for a new route from the trails and summits its trail-snapped parts follow.
export function suggestName(doc){
  const legs=doc.routing?.legs||[];
  const shape=doc.outAndBack?'outAndBack':routeShape(doc.points||[]);
  return composeName({trails:legs.flatMap(l=>l.trails||[]),peaks:legs.flatMap(l=>l.peaks||[]),outAndBack:shape==='outAndBack',loop:shape==='loop'});
}
// The name a hike was given automatically (by the iPhone, Apple Health import or a browser recording), which a
// suggestion may replace; a name someone typed is left alone.
export const hasAutomaticName=name=>/^(Hike|Walk|Recorded hike|(Apple Watch|Health) (hike|walk))\b/.test(name||'');

export function hasUnsavedChanges(doc,saved,keys=editableKeys){
  if(!saved)return doc.points.length>0||doc.checkpoints.length>0||!!doc.startTime;
  return keys.some(key=>key in doc||key in saved?JSON.stringify(comparable(doc[key],key))!==JSON.stringify(comparable(saved[key],key)):false);
}

export function plannerSaveState({points,dirty,draft,saving,routing,removing,name,suggest,sent}){
  const action=suggest?'Send suggestion':draft?'Finalize draft':'Save';
  if(saving)return {label:'Saving…',reason:'Waiting for the save to finish.'};
  if(removing)return {label:action,reason:'This route is being removed.'};
  if(routing)return {label:action,reason:'Wait for the route calculation to finish.'};
  if(points<2)return {label:action,reason:'Add at least two route points to save.'};
  if(!name.trim())return {label:action,reason:'Enter a route name to save.'};
  if(suggest&&sent)return {label:'Suggestion sent',reason:'The owner has your latest suggestion.'};
  if(!dirty&&!draft)return {label:'Saved',reason:'All changes saved.'};
  return {label:action,reason:''};
}

// No hiking into lakes or the sea (2026-11-21). Only straight pieces are checked: Point draw legs and a snapped leg's
// straight ends (traced, recorded and imported tracks are left alone); snapped trails cross water on bridges. water(lines) → [{run,start,end}] (/api/water):
// a straight leg may not start or end in open water, and no straight piece may run more than 100 m over it. If the
// check cannot be made (offline, no basemap), the edit goes through.
export const WATER_RUN=100;
export async function checkWater(candidate,indices,water){
  const pieces=[];
  for(const i of indices){const leg=candidate.legs[i];if(!leg?.points?.length)continue;
    if(leg.mode!=='snap'){if(leg.points.length===2)pieces.push({pts:leg.points,ends:true});}
    else for(const [a,b] of leg.offTrail||[])pieces.push({pts:leg.points.slice(a,b+1),ends:true});}
  if(!pieces.length)return;
  // At most a few seconds: a slow answer must not hold up drawing.
  let res;try{res=await Promise.race([water(pieces.slice(0,20).map(p=>p.pts)),new Promise(r=>setTimeout(()=>r(null),4000))]);}catch{return;}
  if(!res?.available)return;
  pieces.forEach((p,k)=>{const r=res.lines?.[k];if(!r)return;
    if(p.ends&&(r.start||r.end))throw Error('That point is in a lake or the sea. Put it on land.');
    if(r.run>WATER_RUN)throw Error('This line crosses open water. Go around it, or use Snap to trails.');});
}

// Display weight in CSS pixels. Keep the direction chevrons inside the route.
export const routeStrokeWidth=weight=>Math.min(12,Math.max(7,Number(weight)||4));
