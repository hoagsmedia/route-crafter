// "I forgot to resume": a pause during which the hiker kept walking leaves a gap in the GPS track. These pure functions
// find such gaps and fill one with the most likely path, marked as assumed (drawn dashed). The server picks the path
// (it has the routes, earlier hikes and trail network); this file is shared with Node tests.
import {distance,trackSegments,inPause} from './geo.js';

const time=p=>Date.parse(p?.time);
// The recorded points either side of pause i: the last at or before it began, the first at or after it ended.
export function gapEnds(item,i){
  const pause=item.pauses?.[i];if(!pause)return null;const from=Date.parse(pause.from),to=Date.parse(pause.to);
  let a=-1,b=-1;item.points.forEach((p,k)=>{const t=time(p);if(t<=from)a=k;if(b<0&&t>=to)b=k;});
  // GPS fixes recorded during the pause (a watch that kept logging) are real: never replaced by a guess.
  if(!(a>=0&&b===a+1))return null;
  // Back-to-back pauses inside the same gap share it: their step-counter distances add up.
  const ta=time(item.points[a]),tb=time(item.points[b]),inGap=(item.pauses||[]).filter(q=>Date.parse(q.from)>=ta&&Date.parse(q.to)<=tb);
  const walked=inGap.some(q=>Number.isFinite(q.walked))?inGap.reduce((n,q)=>n+(Number.isFinite(q.walked)?q.walked:0),0):undefined;
  return {a,b,pause,walked,straight:distance([item.points[a],item.points[b]])};
}
// Pauses that look like a forgotten Resume or lost GPS: the hiker reappears more than 30 m from where the track
// stopped (beyond GPS wander at a rest stop), or the iPhone's step counter saw them walk. A rest stop resumes where it
// paused.
// Pauses back to back with no point between them share one gap: it is listed once (the first pause).
export function forgottenResumes(item){
  const seen=new Set();
  return (item.pauses||[]).map((_,i)=>({i,...gapEnds(item,i)})).filter(g=>{if(!g.pause||!(g.straight>30||(g.walked??0)>150))return false;const key=g.a+':'+g.b;if(seen.has(key))return false;seen.add(key);return true;});
}
// Brief GPS drop-outs and auto-pause flickers on a Watch or Health hike: any break of at most 90 s and 250 m (however
// short). They are filled in on their own (dotted), so the line runs on; longer ones are told.
export function gpsBlips(item){const seen=new Set();
  return (item.pauses||[]).map((_,i)=>({i,...gapEnds(item,i)})).filter(g=>{if(!g.pause)return false;const k=g.a+':'+g.b;if(seen.has(k))return false;seen.add(k);
    return Date.parse(g.pause.to)-Date.parse(g.pause.from)<=90000&&g.straight<=250;});}
// What was actually walked and recorded: the track split at pauses, with filled-in (assumed) stretches left out (their
// end points are real and kept). Gap filling, learned trails and exports use only this, so a guess never becomes
// evidence for another guess, and no path ever runs across a pause.
export function recordedSegments(item){
  // Fixes logged while paused (a drive, a watch that kept recording) are not walked: they are left out too.
  const inside=inPause(item.pauses),withoutPaused=seg=>seg.filter(p=>!inside(time(p)));
  const points=item.points||[],ranges=item.assumed||[];if(!ranges.length)return trackSegments(points,item.pauses).map(withoutPaused).filter(s=>s.length);
  const guessed=new Set(),endsRun=new Set(ranges.map(r=>r.from));for(const r of ranges)for(let k=r.from+1;k<r.to;k++)guessed.add(k);
  const runs=[];let run=[];points.forEach((p,k)=>{if(guessed.has(k))return;run.push(p);if(endsRun.has(k)){runs.push(run);run=[];}});if(run.length)runs.push(run);
  return runs.flatMap(r=>trackSegments(r,item.pauses)).map(withoutPaused).filter(s=>s.length);
}
// The stretch of `line` (one unbroken recorded segment) that runs from near a to near b (either direction), as points
// from a to b. A pass that includes a skipped point (the gap's own ends on this hike's track) does not count. With several passes (an out & back), the
// shortest stretch wins. Null when the line does not pass near both.
export function pathBetween(line,a,b,{near=80,skip=[]}={}){
  if(!(line?.length>1))return null;
  // Runs of consecutive vertices near a point, each reduced to its closest vertex.
  const runs=q=>{const out=[];let run=null;line.forEach((p,k)=>{const d=distance([p,q]);if(d<=near){if(!run||k!==run.end+1){run={best:k,d,end:k,start:k};out.push(run);}else{run.end=k;if(d<run.d){run.d=d;run.best=k;}}}});
    return out.filter(r=>!line.slice(r.start,r.end+1).some(p=>skip.includes(p))).map(r=>r.best);};
  const as=runs(a),bs=runs(b);let best=null;
  for(const i of as)for(const j of bs){if(i===j)continue;const part=i<j?line.slice(i,j+1):line.slice(j,i+1).reverse(),m=distance(part);if(!best||m<best.m)best={points:part,m};}
  return best;
}
// The shortest stretch from near a to near b along any one recorded segment of a hike (never across a pause or a gap).
export function pathAlong(item,a,b,opts){
  let best=null;for(const seg of recordedSegments(item)){const found=pathBetween(seg,a,b,opts);if(found&&(!best||found.m<best.m))best=found;}return best;
}
// Choose among candidate paths (in order of trust). With the step counter's distance, the first path within 30%
// (or 150 m) of it wins, else the closest; without it, the first path no more than three times the straight gap.
export function choosePath(candidates,straight,walked){
  const ok=candidates.filter(c=>c?.points?.length>1);if(!ok.length)return null;
  if(Number.isFinite(walked)&&walked>0){const fit=ok.find(c=>Math.abs(c.m-walked)<=Math.max(.3*walked,150));return fit||ok.reduce((x,y)=>Math.abs(y.m-walked)<Math.abs(x.m-walked)?y:x);}
  return ok.find(c=>c.m<=3*straight+200)||ok.at(-1);
}
// The hike with pause i filled by `path` (from its a end to its b end): the path's inner points get times spread by
// distance across the pause (and heights when known), the pause becomes walking time, and the new points are listed
// in `assumed` so they are drawn dashed. trimmedAt marks it as edited on the server, so re-uploading the original
// recording from a phone cannot undo the fill.
export function fillGap(item,i,path,source,now=new Date()){
  const g=gapEnds(item,i);if(!g)throw Error('That pause no longer has a gap to fill.');
  const A=item.points[g.a],B=item.points[g.b],inner=(path.length>2?path.slice(1,-1):[]).map(p=>({lat:p.lat,lng:p.lng,altitude:p.altitude}));
  const chain=[A,...inner,B],cum=[0];for(let k=1;k<chain.length;k++)cum.push(cum[k-1]+distance([chain[k-1],chain[k]]));
  const total=cum.at(-1)||1,ta=time(A),tb=time(B),hasHeights=Number.isFinite(A.altitude)&&Number.isFinite(B.altitude);
  const filled=inner.map((p,k)=>{const f=cum[k+1]/total,altitude=Number.isFinite(p.altitude)?p.altitude:hasHeights?A.altitude+(B.altitude-A.altitude)*f:undefined;
    return {lat:p.lat,lng:p.lng,time:new Date(ta+(tb-ta)*f).toISOString(),...(Number.isFinite(altitude)?{altitude}:{})};});
  const points=[...item.points.slice(0,g.a+1),...filled,...item.points.slice(g.b)],removed=g.b-g.a-1,delta=filled.length-removed;
  // Earlier fills: those after the gap move with the new points; one overlapping the gap merges with the new stretch
  // (the points between A and B were replaced), so ranges never nest or overlap.
  let fresh={from:g.a,to:g.a+filled.length+1,source};const assumed=[];
  for(const r of item.assumed||[]){
    if(r.to<=g.a)assumed.push(r);else if(r.from>=g.b)assumed.push({...r,from:r.from+delta,to:r.to+delta});
    else fresh={from:Math.min(fresh.from,r.from),to:Math.max(fresh.to,r.to>=g.b?r.to+delta:fresh.to),source};}
  assumed.push(fresh);assumed.sort((x,y)=>x.from-y.from);
  // Every pause inside the filled span goes (back-to-back pauses share one gap): that time is now walking time.
  const ta0=time(A),tb0=time(B),pauses=item.pauses.filter(p=>!(Date.parse(p.from)>=ta0&&Date.parse(p.to)<=tb0));
  const {pauses:_p,assumed:_a,...rest}=item;
  return {...rest,points,assumed,...(pauses.length?{pauses}:{}),trimmedAt:now.toISOString()};
}
// The assumed stretches of a hike as point lists, for drawing them differently.
export const assumedLines=item=>(item.assumed||[]).map(r=>item.points.slice(r.from,r.to+1)).filter(l=>l.length>1);
