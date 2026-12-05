// Three-way merge of a planned route, for two people editing it at the same time.
// `base` is the version both started from, `theirs` the version saved meanwhile, `mine` the local edits on top of base.
// Route points are matched by position (a point that did not move keeps its exact coordinates), so changes to
// different parts of the route both survive. Legs are taken whole from whichever side changed them; a leg between a
// point of mine and a point of theirs that no version has is listed in `resnap`, to be calculated before saving.
// The same part changed by both: the later save (mine) wins, and `overlaps` says how many places that happened.
// Pure data in, data out: shared by the planner and its Node tests.
import {routingOf,routePath,flatten,metres,ONE_WAY_LIMIT} from './route-edit.js';

const key=p=>`${p.lat},${p.lng}`;
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

// Changes from `a` to `b` as hunks over a's indices: a[s,e) replaced by b[bs,be). Longest common subsequence on
// coordinates; at most 500 points a route, so the n² table is small.
export function diff(a,b){
  const n=a.length,m=b.length,ka=a.map(key),kb=b.map(key),L=Array.from({length:n+1},()=>new Uint16Array(m+1));
  for(let i=n-1;i>=0;i--)for(let j=m-1;j>=0;j--)L[i][j]=ka[i]===kb[j]?L[i+1][j+1]+1:Math.max(L[i+1][j],L[i][j+1]);
  const hunks=[],map=new Array(n).fill(-1);let i=0,j=0,h=null;
  const close=()=>{if(h){h.e=i;h.be=j;hunks.push(h);h=null;}};
  while(i<n||j<m){
    if(i<n&&j<m&&ka[i]===kb[j]){close();map[i]=j;i++;j++;}
    else{h??={s:i,bs:j};if(j<m&&(i>=n||L[i][j+1]>=L[i+1][j]))j++;else i++;}
  }
  close();return {hunks,map};
}

const overlap=(x,y)=>x.s===x.e&&y.s===y.e?x.s===y.s:x.s===x.e?x.s>y.s&&x.s<y.e:y.s===y.e?y.s>x.s&&y.s<x.e:x.s<y.e&&y.s<x.e;

export function mergeRouting(base,mine,theirs){
  const dm=diff(base.anchors,mine.anchors),dt=diff(base.anchors,theirs.anchors);
  // Group overlapping hunks; a group with hunks from both sides is a clash, and mine (the later save) wins it.
  const all=[...dm.hunks.map(h=>({...h,side:'mine'})),...dt.hunks.map(h=>({...h,side:'theirs'}))].sort((x,y)=>x.s-y.s||x.e-y.e);
  const groups=[];
  for(const h of all){const g=groups.find(g=>g.items.some(x=>overlap(x,h)));if(g){g.items.push(h);g.s=Math.min(g.s,h.s);g.e=Math.max(g.e,h.e);}else groups.push({s:h.s,e:h.e,items:[h]});}
  // Merging groups can make them overlap each other (a long hunk spanning two): join until stable.
  for(let changed=true;changed;){changed=false;for(let a=0;a<groups.length&&!changed;a++)for(let b=a+1;b<groups.length&&!changed;b++){
    const x=groups[a],y=groups[b];if(x.items.some(p=>y.items.some(q=>overlap(p,q)))){x.items.push(...y.items);x.s=Math.min(x.s,y.s);x.e=Math.max(x.e,y.e);groups.splice(b,1);changed=true;}}}
  groups.sort((x,y)=>x.s-y.s||x.e-y.e);
  let overlaps=0;
  // Each result point remembers where it came from, so legs can be taken from a version that has them.
  const out=[];let i=0;
  const keep=k=>out.push({p:base.anchors[k],b:k,m:dm.map[k],t:dt.map[k]});
  // One side's version of base[g.s,g.e): its replacement points, and the base points it left alone, in order.
  const versionOf=(g,side)=>{const src=side==='mine'?mine:theirs,tag=side==='mine'?'m':'t',own=g.items.filter(h=>h.side===side).sort((x,y)=>x.s-y.s||x.e-y.e),list=[];
    for(let k=g.s,h=0;k<g.e||h<own.length;){
      if(h<own.length&&own[h].s<=k){const x=own[h++];for(let q=x.bs;q<x.be;q++)list.push({p:src.anchors[q],[tag]:q});k=Math.max(k,x.e);continue;}
      const entry={p:base.anchors[k],b:k};if(dm.map[k]>=0)entry.m=dm.map[k];if(dt.map[k]>=0)entry.t=dt.map[k];list.push(entry);k++;
    }
    return list;};
  for(const g of groups){
    for(;i<g.s;i++)keep(i);
    const sides=new Set(g.items.map(h=>h.side)),side=sides.has('mine')?'mine':'theirs',chosen=versionOf(g,side);
    // Both changed this part: a clash only if they made it different (the same change made twice is no clash). The same
    // points can still be reached by different paths: each point then remembers theirs too, so the legs are compared below.
    if(sides.size>1){const other=versionOf(g,'theirs');
      if(chosen.map(o=>key(o.p)).join(';')!==other.map(o=>key(o.p)).join(';'))overlaps++;
      else chosen.forEach((o,n)=>{if(other[n].t!==undefined)o.t=other[n].t;});}
    out.push(...chosen);i=g.e;
  }
  for(;i<base.anchors.length;i++)keep(i);
  // A leg between two result points: whoever changed it, else the unchanged one; none at all means calculate it.
  // Legs compare by mode and line only: trail names and off-trail marks are the server's to normalise.
  const legs=[],resnap=[];
  for(let k=0;k+1<out.length;k++){
    const a=out[k],b=out[k+1],pick=(v,x,y)=>x!==undefined&&y===x+1?v.legs[x]:undefined;
    const lb=pick(base,a.b,b.b),lm=pick(mine,a.m,b.m),lt=pick(theirs,a.t,b.t);
    let leg;
    if(lm&&lt){if(sameLeg(lm,lt)||sameLeg(lt,lb))leg=lm;else if(sameLeg(lm,lb))leg=lt;else{leg=lm;overlaps++;}}
    else leg=lm||lt;
    if(!leg){
      // The leg that ran on from this point (or into the next one) in a version that has it.
      const src=[a.m!==undefined&&mine.legs[a.m],a.t!==undefined&&theirs.legs[a.t],b.m>0&&mine.legs[b.m-1],b.t>0&&theirs.legs[b.t-1]].find(Boolean),mode=src?.mode||'snap';
      // A traced leg has no trail to recalculate its bends from: they are carried over, and only its ends follow the points.
      const inner=mode==='point'&&src?src.points.slice(1,-1).map(p=>({lat:p.lat,lng:p.lng})):[];
      leg={mode,points:[{...a.p},...inner,{...b.p}]};resnap.push(k);}
    legs.push(structuredClone(leg));
  }
  // A leg rerouted without moving its points, whose end the other person then moved: that reroute cannot stand (the
  // leg no longer exists). Never dropped silently: counted, so both people are told.
  // (A clash on a leg both still share was counted above; this is only for legs whose ends are no longer neighbours.)
  const pair=(x,y)=>key(x)+'|'+key(y),basePairs=new Map(),outPairs=new Set(out.slice(1).map((o,k)=>pair(out[k].p,o.p)));
  base.legs.forEach((l,j)=>{const p=pair(base.anchors[j],base.anchors[j+1]);basePairs.set(p,[...(basePairs.get(p)||[]),legKey(l)]);});
  let lost=0;
  for(const [v,count] of [[mine,c=>lost+=c],[theirs,c=>overlaps+=c]])v.legs.forEach((l,j)=>{const p=pair(v.anchors[j],v.anchors[j+1]),was=basePairs.get(p);
    if(was&&!was.includes(legKey(l))&&!outPairs.has(p))count(1);});
  return {routing:{anchors:out.map(o=>({lat:o.p.lat,lng:o.p.lng})),legs},resnap,overlaps,lost};
}
const legKey=l=>JSON.stringify([l.mode,l.points.map(p=>[p.lat,p.lng])]);
const sameLeg=(a,b)=>!!a&&!!b&&legKey(a)===legKey(b);

// Waypoints merge one by one: each side's additions and removals both apply, so two people adding different waypoints
// keep both. A waypoint is followed by its id (route-edit.js waypointId) through renames and moves: two people renaming
// it leave one waypoint (the later save's name), counted as a clash; removed by one and changed by the other, it stays.
// A waypoint without an id (made before ids) is only ever itself at exactly its place and name: a change to it reads as
// removed and added, so nothing is ever lost (two renames then keep both). Guessing by place or name alone would mistake
// a new waypoint someone added in the same spot, or with the same name, for the old one, and drop it.
const placeKey=w=>JSON.stringify([w.lat,w.lng,w.name]);
// Keep old proposal keys stable for unscheduled waypoints. `guide` is not part of it: whether a waypoint still guides
// a tap is the owner's own editing state, and must not turn an accepted suggestion back into a pending or stale one.
const wkey=w=>w.targetTime?JSON.stringify([w.lat,w.lng,w.name,w.targetTime]):placeKey(w);
const sameWaypoint=(b,w)=>b.id?w.id===b.id:!w.id&&placeKey(w)===placeKey(b);
// Where each base waypoint went on one side: base waypoint → index on that side (absent: removed).
function followWaypoints(base,side){
  const to=new Map(),used=new Set();
  for(const b of base){const j=side.findIndex((w,i)=>!used.has(i)&&sameWaypoint(b,w));if(j>=0){used.add(j);to.set(b,j);}}
  return {to,used};
}
function mergeWaypoints(base=[],mine=[],theirs=[]){
  const M=followWaypoints(base,mine),T=followWaypoints(base,theirs),from=new Map([...T.to].map(([b,j])=>[j,b])),taken=new Set(),out=[];let overlaps=0;
  theirs.forEach((w,j)=>{const b=from.get(j);
    // Not in the base: added on their side. The same waypoint may be mine too (my own save got through but its reply
    // was lost, so my base is older): then it is the one waypoint, and my later change to it wins, counted.
    if(!b){const i=w.id?mine.findIndex((x,k)=>!M.used.has(k)&&!taken.has(k)&&x.id===w.id):-1;
      if(i<0)return out.push(w);taken.add(i);out.push(mine[i]);if(wkey(mine[i])!==wkey(w))overlaps++;return;}
    const i=M.to.get(b);if(i===undefined){if(wkey(w)!==wkey(b)){out.push(w);overlaps++;}return;}// I removed it: gone, unless they changed it
    const m=mine[i],merged={...(placeKey(m)===placeKey(b)?w:m)};
    // A rename or move can merge independently of a target edit (including clearing it).
    const time=m.targetTime===b.targetTime?w.targetTime:m.targetTime;
    if(time)merged.targetTime=time;else delete merged.targetTime;
    const guide=(m.guide===false)===(b.guide===false)?w.guide:m.guide;
    if(guide===false)merged.guide=false;else delete merged.guide;
    if((placeKey(m)!==placeKey(b)&&placeKey(w)!==placeKey(b)&&placeKey(m)!==placeKey(w))||
      (m.targetTime!==b.targetTime&&w.targetTime!==b.targetTime&&m.targetTime!==w.targetTime))overlaps++;
    out.push(merged);});
  // They removed it and I changed it: mine stays.
  for(const b of base)if(!T.to.has(b)){const i=M.to.get(b);if(i!==undefined&&wkey(mine[i])!==wkey(b)){out.push(mine[i]);overlaps++;}}
  // What I added. Only an exact copy already there is left out (a shared id alone is not enough: an older copy of a route
  // can hold two waypoints with one id, and neither may vanish).
  mine.forEach((w,i)=>{if(!M.used.has(i)&&!taken.has(i)&&!out.some(o=>(o.id||'')===(w.id||'')&&wkey(o)===wkey(w)))out.push(w);});
  return {checkpoints:structuredClone(out),overlaps};
}
// Lines merge by id. A line can hold several people's stretches (only each stretch's drawer changes it): a merge that
// would drop a stretch the other version added (someone else's, or yours from another device) keeps their version of
// the line whole, and `lost` says so. A line one side removed and the other left alone is gone; removed by one side
// (joined into the route there, or deleted) and changed by the other: the change is kept only if it is not now in the
// route, and counted.
const routingKey=r=>JSON.stringify([r.anchors.map(key),r.legs.map(legKey)]);
function mergeLines(base=[],mine=[],theirs=[],theirRoute=[]){
  const inRoute=new Set(theirRoute.map(stretchKey)),kept=(x,r)=>{const have=new Set(r.legs.map(stretchKey));return x.legs.every(g=>have.has(stretchKey(g)));};
  const B=new Map(base.map(l=>[l.id,l])),M=new Map(mine.map(l=>[l.id,l])),T=new Map(theirs.map(l=>[l.id,l]));
  const ids=[...new Set([...theirs.map(l=>l.id),...mine.map(l=>l.id)])],out=[];let overlaps=0,lost=0;
  for(const id of ids){const b=B.get(id),m=M.get(id),t=T.get(id),changed=x=>!b||routingKey(x.routing)!==routingKey(b.routing);
    if(!b){out.push(structuredClone(m||t));continue;}
    if(!m){if(t&&changed(t)){out.push(structuredClone(t));lost++;}continue;}
    if(!t){if(changed(m)){if(b.routing.legs.some(g=>inRoute.has(stretchKey(g)))){lost++;continue;}out.push(structuredClone(m));overlaps++;}continue;}
    if(!changed(m)){out.push(structuredClone(t));continue;}
    if(!changed(t)){out.push(structuredClone(m));continue;}
    // Both devices changed it: merge, and if a join would need calculating, the later save's line stands whole.
    const r=mergeRouting(b.routing,m.routing,t.routing),added={legs:t.routing.legs.filter(g=>!b.routing.legs.some(x=>stretchKey(x)===stretchKey(g)))};
    if(r.resnap.length||!kept(added,r.routing)){out.push(structuredClone(t));lost++;continue;}
    overlaps+=r.overlaps;out.push({...structuredClone(m),routing:r.routing});
  }
  return {lines:out,overlaps,lost};
}
// The fields of a route that people edit (and that a merge, or another person's version, brings in). The folder is one:
// a route moved out of a shared folder on one device must not be put back by a later save from another.
export const MERGED=['name','notes','folder','checkpoints','routing','points','color','weight','dashed','outAndBack','lines','trip','entryDate','permitEntry','startTime'];
const FIELDS=['name','notes','folder','color','weight','dashed','outAndBack','trip','entryDate','permitEntry','startTime'],DEFAULTS={notes:'',folder:'',color:'#274e3c',weight:4,dashed:false,outAndBack:false,trip:'',entryDate:'',permitEntry:'',startTime:''};
// The whole route: geometry via mergeRouting, waypoints one by one, the other fields whole (mine wins where both changed one).
export function mergeRoute(base,mine,theirs){
  const r=mergeRouting(routingOf(base),routingOf(mine),routingOf(theirs)),out={...theirs};let overlaps=r.overlaps;
  for(const f of FIELDS){const v=x=>x[f]??DEFAULTS[f],b=v(base),m=v(mine),t=v(theirs);
    if(same(m,b))continue;if(!same(t,b)&&!same(t,m))overlaps++;
    if(mine[f]===undefined)delete out[f];else out[f]=structuredClone(mine[f]);}
  const W=mergeWaypoints(base.checkpoints,mine.checkpoints,theirs.checkpoints);out.checkpoints=W.checkpoints;overlaps+=W.overlaps;
  const L=mergeLines(base.lines,mine.lines,theirs.lines,routingOf(theirs).legs);overlaps+=L.overlaps;if(L.lines.length)out.lines=L.lines;else delete out.lines;
  // The stored path: the way back too for an out & back, or a later save would keep only the way out.
  // Both ways out added together can be too long to double (the planner's own rule): one way again, and `oneWay` says so.
  const oneWay=!!out.outAndBack&&flatten(r.routing).length>ONE_WAY_LIMIT;if(oneWay)delete out.outAndBack;
  out.routing=r.routing;out.points=routePath(r.routing,!!out.outAndBack);
  return {doc:out,resnap:r.resnap,overlaps,lost:r.lost+L.lost,oneWay};
}

// A leg in the other direction (its off-trail and rough marks follow the reversed points).
export function reverseLeg(l){const n=l.points.length;
  return {...structuredClone(l),points:[...l.points].reverse(),...(l.offTrail?{offTrail:l.offTrail.map(([s,e])=>[n-1-e,n-1-s]).reverse()}:{}),...(l.rough?{rough:l.rough.map(([s,e])=>[n-1-e,n-1-s]).reverse()}:{})};}
// A line's legs in the other direction.
function reversed(r){return {anchors:[...r.anchors].reverse(),legs:[...r.legs].reverse().map(reverseLeg)};}
// What a stretch is, whoever holds it and whichever way it runs (a line turned round to join keeps its stretches): its
// shape and everything said about it (trail names, off-trail and rough marks, summits), not who drew it.
const legShapeOf=l=>JSON.stringify([l.mode,l.points.map(p=>[p.lat,p.lng]),l.offTrail||null,l.rough||null,(l.trails||[]).map(t=>[t.name,Math.round(t.m)]),(l.peaks||[]).map(p=>[p.name,p.ele??null])]);
export function stretchKey(l){const a=legShapeOf(l),b=legShapeOf(reverseLeg(l));return a<b?a:b;}
// ---- On a shared line, what a change may not do to the stretches someone else drew (the server refuses the save; the
// planner says so first, with the same rules). ----
/** Who drew a stretch that `after` no longer holds, or null. Counted: a line out and back along one trail holds the same
 *  stretch twice, and one copy never stands in for both. */
export function heldStretch(before,after,login){
  const have=new Map();for(const g of after?.legs||[]){const k=stretchKey(g);have.set(k,(have.get(k)||0)+1);}
  for(const g of before?.legs||[]){if(!g.by||g.by===login)continue;const k=stretchKey(g),n=have.get(k)||0;if(!n)return g.by;have.set(k,n-1);}
  return null;}
/** The route points at either end of a stretch someone else drew. A calculation leaves them exactly where they are
 *  (calculate's `pinned`): snapping the stretch you add would otherwise pull their end onto the trail, however little,
 *  and that is a change to their stretch. */
export function heldAnchors(routing,login){const out=new Set();(routing?.legs||[]).forEach((g,i)=>{if(g.by&&g.by!==login){out.add(i);out.add(i+1);}});return out;}
// Join someone's own line onto the route: onto whichever end of the route is nearest one of the line's ends (the line
// turned round if needed), so the result is still one path. Ends closer than 2 m become one point; otherwise a leg
// joins them, listed in `resnap` to be calculated (snapped to the trail, never left as a silent straight line).
export function joinLine(route,line,onto=null){
  const R=structuredClone(route),L0=structuredClone(line);
  if(!L0.anchors.length)return {routing:R,resnap:[],at:'none'};
  if(!R.anchors.length)return {routing:L0,resnap:[],at:'whole'};
  const rs=R.anchors[0],re=R.anchors.at(-1),ls=L0.anchors[0],le=L0.anchors.at(-1);
  // [route end used, line end used, distance]
  const options=[['end','start',metres(re,ls)],['end','end',metres(re,le)],['start','end',metres(rs,le)],['start','start',metres(rs,ls)]].filter(o=>!onto||o[0]===onto).sort((a,b)=>a[2]-b[2]);
  const [routeEnd,lineEnd,gap]=options[0];
  // Turn the line so it runs on from the route's end (or into the route's start).
  const L=routeEnd==='end'?(lineEnd==='start'?L0:reversed(L0)):(lineEnd==='end'?L0:reversed(L0));
  const [first,second]=routeEnd==='end'?[R,L]:[L,R];
  const a=first.anchors.at(-1),b=second.anchors[0];
  // Ends within 2 m: a tiny straight connector between them. No stretch is bent to meet the other (each is its
  // drawer's, exactly as drawn).
  if(a.lat===b.lat&&a.lng===b.lng)return {routing:{anchors:[...first.anchors,...second.anchors.slice(1)],legs:[...first.legs,...second.legs]},resnap:[],at:routeEnd};
  if(gap<2)return {routing:{anchors:[...first.anchors,...second.anchors],legs:[...first.legs,{mode:'point',points:[{lat:a.lat,lng:a.lng},{lat:b.lat,lng:b.lng}]},...second.legs]},resnap:[],at:routeEnd};
  return {routing:{anchors:[...first.anchors,...second.anchors],legs:[...first.legs,{mode:'snap',points:[{...a},{...b}]},...second.legs]},resnap:[first.legs.length],at:routeEnd};
}

// ---- Suggested changes. Someone who may only suggest (route-merge's other half: they never change the route itself)
// sends their version as a proposal, with the route it started from (`base`). The owner sees what changed as sections:
// stretches between two route points both versions kept, each accepted or declined on its own. Accepting splices in the
// suggested points and their legs exactly (the ends are the kept points themselves, so nothing is recalculated). ----
// A stretch of a route between anchor indices from..to (-1: from the start; anchors.length: to the end), with its legs.
function region(r,from,to){const n=r.anchors.length;return {anchors:r.anchors.slice(Math.max(from,0),Math.min(to,n-1)+1),legs:r.legs.slice(Math.max(from,0),Math.min(to,n-1))};}
// A short, stable name for a section (what a decline remembers).
const hash=s=>{let h=2166136261;for(let i=0;i<s.length;i++)h=Math.imul(h^s.charCodeAt(i),16777619);return (h>>>0).toString(36);};
/** The sections where `prop` differs from `base`: {key, base:[from,to], prop:[from,to]}. */
export function proposalSections(base,prop){
  const m=diff(base.anchors,prop.anchors).map,n=base.anchors.length,pl=prop.anchors.length,out=[];
  const add=(bf,bt,pf,pt)=>{const b=routingKey(region(base,bf,bt)),p=routingKey(region(prop,pf,pt));if(b!==p)out.push({key:hash(b+'>'+p),base:[bf,bt],prop:[pf,pt]});};
  const kept=[];m.forEach((j,i)=>{if(j>=0)kept.push(i);});
  if(!kept.length){if(n||pl)add(-1,n,-1,pl);return out;}
  if(kept[0]>0||m[kept[0]]>0)add(-1,kept[0],-1,m[kept[0]]);
  for(let k=1;k<kept.length;k++)add(kept[k-1],kept[k],m[kept[k-1]],m[kept[k]]);
  const last=kept.at(-1);if(last<n-1||m[last]<pl-1)add(last,n,m[last],pl);
  return out;
}
/** Where a section stands on the route as it is now: 'pending' (that stretch is still as the suggestion found it, at
 *  `at` = [from,to] in `current`), 'accepted' (it already reads as suggested) or 'stale' (changed since: it cannot apply). */
// One comparison of two versions serves every section of a suggestion. Worked out again for each, a suggestion touching
// 250 stretches of a 500-point route took a second per count on the server (everyone waits) and per redraw in the planner.
// Remembered by what the points are, not by object: a route's points are also changed in place (Reverse).
let lastMap=null;
function mapBetween(a,b){const ka=a.map(key).join(';'),kb=b.map(key).join(';');
  if(lastMap?.ka!==ka||lastMap.kb!==kb)lastMap={ka,kb,map:diff(a,b).map};return lastMap.map;}
export function sectionStatus(base,current,prop,sec){
  const m=mapBetween(base.anchors,current.anchors),n=base.anchors.length,cn=current.anchors.length;
  const [bf,bt]=sec.base,cf=bf<0?-1:m[bf],ct=bt>=n?cn:m[bt];
  if(bf>=0&&cf<0||bt<n&&ct<0)return {status:'stale'};
  const now=routingKey(region(current,cf,ct));
  if(now===routingKey(region(prop,...sec.prop)))return {status:'accepted',at:[cf,ct]};
  if(now===routingKey(region(base,bf,bt)))return {status:'pending',at:[cf,ct]};
  return {status:'stale'};
}
/** `current` with one pending section of `prop` put in (at = sectionStatus(...).at). */
export function applySection(current,prop,sec,at){
  const c=structuredClone(current),p=structuredClone(prop),[cf,ct]=at,[pf,pt]=sec.prop,pl=p.anchors.length;
  return {anchors:[...c.anchors.slice(0,cf+1),...p.anchors.slice(pf+1,pt),...c.anchors.slice(ct)],
    legs:[...c.legs.slice(0,Math.max(cf,0)),...p.legs.slice(Math.max(pf,0),Math.min(pt,pl-1)),...c.legs.slice(ct)]};
}
// Waypoints suggested: added, changed (renamed or moved) or removed, matched by id (else exactly by place and name).
/** {key, kind:'add'|'change'|'remove', from?, to?} for each waypoint the suggestion adds, changes or removes. */
export function waypointSuggestions(base=[],prop=[]){
  const out=[],used=new Set();
  for(const b of base){const j=prop.findIndex((w,i)=>!used.has(i)&&sameWaypoint(b,w));
    if(j<0){out.push({kind:'remove',from:b});continue;}used.add(j);if(wkey(prop[j])!==wkey(b))out.push({kind:'change',from:b,to:prop[j]});}
  // An added waypoint without an id is known by how many like it there are: the second identical one is its own suggestion.
  const count=(list,w)=>list.filter(x=>!x.id&&wkey(x)===wkey(w)).length;let seen=new Map();
  prop.forEach((w,i)=>{if(used.has(i))return;const k=wkey(w),n=seen.get(k)||0;seen.set(k,n+1);out.push({kind:'add',to:w,...(w.id?{}:{need:count(base,w)+n+1})});});
  seen=new Map();
  return out.map(s=>{const sig=s.kind+JSON.stringify([s.from&&wkey(s.from),s.to&&wkey(s.to)]),n=seen.get(sig)||0;seen.set(sig,n+1);return {...s,key:hash(sig+(n?'#'+n:''))};});
}
/** 'pending', 'accepted' or 'stale' for a waypoint suggestion against the waypoints as they are now. */
export function waypointStatus(current=[],s){
  const find=w=>current.find(c=>sameWaypoint(w,c)),now=s.from&&find(s.from);
  if(s.kind==='add')return (s.to.id?current.some(c=>c.id===s.to.id):current.filter(c=>!c.id&&wkey(c)===wkey(s.to)).length>=s.need)?'accepted':'pending';
  if(s.kind==='remove')return now?wkey(now)===wkey(s.from)?'pending':'stale':'accepted';
  if(!now)return current.some(c=>wkey(c)===wkey(s.to))?'accepted':'stale';return wkey(now)===wkey(s.to)?'accepted':wkey(now)===wkey(s.from)?'pending':'stale';
}
/** The waypoints with one pending suggestion put in. */
export function applyWaypoint(current=[],s){
  const c=structuredClone(current);if(s.kind==='add')return [...c,structuredClone(s.to)];
  const i=c.findIndex(w=>sameWaypoint(s.from,w));if(i<0)return c;if(s.kind==='remove'){c.splice(i,1);return c;}c[i]=structuredClone(s.to);return c;
}
