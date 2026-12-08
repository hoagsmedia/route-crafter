export const keyOf=points=>{let h=points.length;for(const p of points)h=(Math.imul(h,31)+Math.round(p.lat*1e6)*7+Math.round(p.lng*1e6))|0;return String(h);};
/** Horizontal great-circle length on a sphere of radius 6,371,000 metres. */
export function distance(points) {
  let m=0;const rad=n=>n*Math.PI/180;
  for(let i=1;i<points.length;i++){const a=points[i-1],b=points[i];const x=Math.sin(rad(b.lat-a.lat)/2)**2+Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(rad(b.lng-a.lng)/2)**2;m+=6371000*2*Math.atan2(Math.sqrt(x),Math.sqrt(Math.max(0,1-x)));}
  return m;
}
export function polygonArea(points){let area=0;const r=Math.PI/180;for(let i=0;i<points.length;i++){const a=points[i],b=points[(i+1)%points.length];let d=(b.lng-a.lng)*r;if(d>Math.PI)d-=2*Math.PI;if(d< -Math.PI)d+=2*Math.PI;area+=d*(2+Math.sin(a.lat*r)+Math.sin(b.lat*r));}return Math.abs(area*6371000**2/2);}
// Even-stride thinning for payloads (e.g. elevation profiles of long recorded tracks); keeps first and last, coordinates only.
export function decimate(points,max=5000){const step=Math.max(1,Math.ceil((points.length-1)/(max-1))),out=[];for(let i=0;i<points.length-1;i+=step)out.push({lat:points[i].lat,lng:points[i].lng});if(points.length)out.push({lat:points.at(-1).lat,lng:points.at(-1).lng});return out;}
/** A line ({lat,lng} points) with only the points needed to stay within `tolerance` metres of it (Douglas–Peucker):
 *  a light copy for overview drawing that never cuts across a bend, unlike keeping every n-th point. */
export function simplifyLine(points,tolerance=6){const n=points.length;if(n<3)return points.slice();
  const kx=111320*Math.cos(points[0].lat*Math.PI/180),x=new Float64Array(n),y=new Float64Array(n),keep=new Uint8Array(n);
  for(let i=0;i<n;i++){x[i]=points[i].lng*kx;y[i]=points[i].lat*110540;}keep[0]=keep[n-1]=1;
  const limit=2*Math.ceil(Math.log2(n)),stack=[[0,n-1,0]];
  while(stack.length){const [a,b,depth]=stack.pop(),dx=x[b]-x[a],dy=y[b]-y[a],len2=dx*dx+dy*dy,mid=(a+b)/2;let worst=-1,far=tolerance*tolerance;
    for(let i=a+1;i<b;i++){const px=x[i]-x[a],py=y[i]-y[a],t=len2?Math.max(0,Math.min(1,(px*dx+py*dy)/len2)):0;
      const d=(px-t*dx)**2+(py-t*dy)**2;
      if(d>far||(d===far&&worst>=0&&Math.abs(i-mid)<Math.abs(worst-mid))){far=d;worst=i;}}
    if(worst<0)continue;
    // A slanted zigzag can peel off one end even without ties. Check both halves at the same tolerance.
    if(depth>=limit)worst=Math.floor(mid);
    keep[worst]=1;stack.push([a,worst,depth+1],[worst,b,depth+1]);}
  return points.filter((p,i)=>keep[i]);}
/** Where a line ({lat,lng} points) passes the same ground twice: a loop that shares a stretch with itself, or an out &
 *  back. Returns runs [from,to,shared] covering every index in order (neighbouring runs share their end point). A point
 *  is shared when another point at least `apart` metres further along the line lies within `near` metres; shared runs
 *  shorter than `min` metres, and gaps of a few metres, are smoothed away so short crossings do not count. */
export function laneRuns(points,{near=8,apart=60,min=25}={}){
  // Stationary fixes all have the same neighbours. Analyse that position once.
  const index=[];for(let i=0;i<points.length;i++)if(!i||points[i].lat!==points[i-1].lat||points[i].lng!==points[i-1].lng)index.push(i);
  const n=index.length,last=Math.max(0,points.length-1);if(n<2)return [[0,last,false]];
  const lat0=points[0].lat*Math.PI/180,kx=111320*Math.cos(lat0),ky=110540,x=new Float64Array(n),y=new Float64Array(n),along=new Float64Array(n),grid=new Map(),key=(i,j)=>i*1e6+j;
  for(let i=0;i<n;i++){const p=points[index[i]];x[i]=p.lng*kx;y[i]=p.lat*ky;if(i)along[i]=along[i-1]+Math.hypot(x[i]-x[i-1],y[i]-y[i-1]);const k=key(Math.floor(x[i]/near),Math.floor(y[i]/near));let c=grid.get(k);if(!c)grid.set(k,c=[]);c.push(i);}
  const matches=(i,accept)=>{const cx=Math.floor(x[i]/near),cy=Math.floor(y[i]/near);
    for(let dx=-1;dx<=1;dx++)for(let dy=-1;dy<=1;dy++)for(const j of grid.get(key(cx+dx,cy+dy))||[]){
      if(Math.abs(along[j]-along[i])>=apart&&Math.hypot(x[j]-x[i],y[j]-y[i])<=near&&(!accept||accept(j)))return true;
    }return false;};
  const shared=new Uint8Array(n);for(let i=0;i<n;i++)shared[i]=matches(i);
  // Bridge only a few metres of missing fixes, then drop isolated crossings.
  for(let i=1;i<n;i++)if(!shared[i]&&shared[i-1]){let j=i;while(j<n&&!shared[j]&&j-i<3)j++;if(j<n&&shared[j]&&along[j]-along[i-1]<=near)for(let k=i;k<j;k++)shared[k]=1;}
  // Two distant vertices can each be visited twice without sharing the edge between them.
  for(let i=0;i<n-1;i++){const length=along[i+1]-along[i];
    shared[i]=shared[i]&&shared[i+1]&&(length<=near||matches(i,j=>matches(i+1,k=>Math.abs(along[k]-along[j])<=length+2*near)));
  }
  for(let i=0;i<n-1;){if(!shared[i]){i++;continue;}let j=i+1;while(j<n-1&&shared[j])j++;
    if(along[j]-along[i]<min)shared.fill(0,i,j);i=j;}
  const runs=[];let start=0,on=shared[0];
  for(let i=1;i<n-1;i++)if(shared[i]!==on){runs.push([index[start],index[i],!!on]);start=i;on=shared[i];}
  runs.push([index[start],last,!!on]);return runs;}
// A recorded track paused with Pause/Resume keeps its pauses as [{from,to}] ISO times. Each pause's start and end
// begin a new segment, so a drawn line, a distance or a walked trail never bridges what happened while paused. Every
// point stays in exactly one segment, in order (callers index into the track through them); fixes logged inside a
// pause form segments of their own, which walkedSegments leaves out.
export function trackSegments(points,pauses){
  if(!pauses?.length)return [points];
  // A point after a pause's start, or at or after its end, opens a new segment (times are whole milliseconds).
  const cuts=pauses.filter(p=>p.to==null||Date.parse(p.from)<Date.parse(p.to)).flatMap(p=>[Date.parse(p.from),Date.parse(p.to)-.5]).filter(Number.isFinite).sort((a,b)=>a-b),out=[];let cur=[],k=0;
  for(const p of points){const t=Date.parse(p.time);let cut=false;while(k<cuts.length&&t>cuts[k]){k++;cut=true;}
    if(cut&&cur.length){out.push(cur);cur=[];}cur.push(p);}
  if(cur.length)out.push(cur);return out;
}
/** Whether a time falls strictly inside one of the pauses (an open pause, still running, covers all after it began). */
export function inPause(pauses){
  const q=(pauses||[]).map(p=>[Date.parse(p.from),p.to==null?Infinity:Date.parse(p.to)]);
  return t=>q.some(([f,to])=>t>f&&t<to);
}
// Fixes logged inside a pause (a watch that kept recording, or a group pause that reached this phone late) are kept in
// the track but are not walked: distance, climb, exports and learned trails leave them out.
export function walkedSegments(points,pauses){
  const segs=trackSegments(points,pauses);if(!pauses?.length)return segs;
  const inside=inPause(pauses);
  return segs.map(s=>s.filter(p=>!inside(Date.parse(p.time)))).filter(s=>s.length);
}
// With no receiver speed, persistent travel can be visible in averaged positions even when adjacent fixes zigzag.
class MotionTrend {
  centres=[]; count=0; latSum=0; lngSum=0; directed=false;
  add(point,accuracy){
    if(!this.count)this.origin=point.lng;
    this.latSum+=point.lat;
    this.lngSum+=(point.lng-this.origin+540)%360-180;
    if(++this.count===40){
      this.centres.push({lat:this.latSum/40,lng:this.origin+this.lngSum/40});
      if(this.centres.length>4)this.centres.shift();
      if(this.centres.length===4){
        const span=distance([this.centres[0],this.centres[3]]);
        this.directed=span>=Math.max(32,7*accuracy)&&span>=0.95*distance(this.centres);
      }
      this.count=0;this.latSum=0;this.lngSum=0;
    }
    return this.directed;
  }
}
/** Count individual moving legs. With no usable speed, look for sustained directed motion in the last 12 legs.
 * Keep their actual lengths while deciding, so detecting departure does not cut the first corner. */
export class WalkedTrack {
  distance=0; gain=0; loss=0;
  constructor(){this.resume();}
  resume(){this.window=[];this.pending=0;this.windowLength=0;this.moving=false;this.trend=undefined;this.reference=undefined;}
  add(point){
    const last=this.window.at(-1);
    const leg=last?distance([last.point,point]):0;
    this.window.push({point,leg});
    this.windowLength+=leg;
    if(this.window.length>13){this.window.shift();this.windowLength-=this.window[0].leg;}
    if(last){
      const accuracy=point.accuracy>0?point.accuracy:5;
      const speed=point.speed;
      const known=Number.isFinite(speed)&&(speed===0||speed>=0.2);
      let moving=known&&(speed>=0.2||(speed===0&&last.point.speed>=0.2));
      if(known)this.trend=undefined;
      else{
        this.trend??=new MotionTrend();
        const sustained=this.trend.add(point,accuracy);
        const path=this.windowLength;
        const net=distance([this.window[0].point,point]);
        const sparse=leg>=Math.max(6,accuracy*1.5)&&(this.window.length===2||path/(this.window.length-1)>=6);
        moving=sparse || (sustained&&net>=Math.max(1,0.1*path)) ||
          (net>=Math.max(4,accuracy*1.5)&&net>=0.75*path) ||
          (this.window.length>=6&&net>=0.92*path&&net>=1);
        if(this.moving && this.window.length>=3){
          const prior=this.window.at(-2).leg;
          moving ||= leg>0 && distance([this.window.at(-3).point,point])>=0.85*(prior+leg);
        }
      }
      this.moving=moving;
      if(!moving){this.pending=known?0:Math.min(12,this.pending+1);return false;}
      this.distance+=leg;
      if(this.pending){
        const start=Math.max(1,this.window.length-1-this.pending);
        // Include the coherent approach only. Earlier wandering belongs to the stop.
        let suffix=leg;
        for(let j=this.window.length-2;j>=start;j--){
          suffix+=this.window[j].leg;
          if(distance([this.window[j-1].point,point])<0.85*suffix)break;
          this.distance+=this.window[j].leg;
        }
        this.pending=0;
      }
    }
    this.addHeight(point.altitude);
    return true;
  }
  addHeight(height){
    if(Number.isFinite(height)){
      const delta=height-this.reference;
      if(this.reference===undefined||Math.abs(delta)>=3){
        this.gain+=Math.max(0,delta||0);
        this.loss+=Math.max(0,-delta||0);
        this.reference=height;
      }
    }
  }
}

/** Replay saved fixes through the live accumulator. Report accepted anchors for the elevation profile. */
export function measureWalk(points,pauses,visit){
  const track=new WalkedTrack();
  for(const [index,segment] of walkedSegments(points,pauses).entries()){
    track.resume();
    for(const point of segment)if(track.add(point))visit?.(point,track.distance,index);
  }
  return track;
}
export const trackDistance=(points,pauses)=>measureWalk(points,pauses).distance;
export const pausedMs=item=>(item.pauses||[]).reduce((n,p)=>{
  const end=Date.parse(p.to??item.endedAt??new Date().toISOString());
  return n+Math.max(0,end-Date.parse(p.from));
},0);

/** Recorded heights at cumulative walked metres. Segment boundaries reset the climb reference. */
export function recordedProfile(item){
  const samples=[];
  let min=Infinity,max=-Infinity;
  const points=item.elevationSource==='barometer'?item.points:item.points.map(p=>({...p,altitude:p.terrainAltitude}));
  const {distance,gain,loss}=measureWalk(points,item.pauses,(point,along,seg)=>{
    if(!Number.isFinite(point.altitude))return;
    min=Math.min(min,point.altitude);max=Math.max(max,point.altitude);
    samples.push({...point,distance:along,seg});
  });
  return {samples,distance,gain,loss,min:samples.length?min:null,max:samples.length?max:null};
}
// The same 3 m dead-band used by terrain profiles, also usable on recorded altitudes.
export function climb(altitudes,threshold=3){let gain=0,loss=0,ref=altitudes[0];for(const a of altitudes){if(a-ref>=threshold){gain+=a-ref;ref=a;}else if(ref-a>=threshold){loss+=ref-a;ref=a;}}return {gain,loss};}
export function activityStats(item){
  const elapsedSeconds=(Date.parse(item.endedAt)-Date.parse(item.startedAt))/1000;
  const profile=recordedProfile(item);
  return {distance:profile.distance,elapsedSeconds,movingSeconds:Math.max(0,elapsedSeconds-pausedMs(item)/1000),
    climb:profile.samples.length?profile.gain:null,startedAt:item.startedAt,endedAt:item.endedAt};
}
// Pauses inside [start, end] only, clipped to it; an unfinished pause ends at end.
export function clipPauses(pauses,start,end){const s=Date.parse(start),e=Date.parse(end);
  // A pause kept whole keeps the step counter's distance (walked); a clipped one cannot (that distance was for all of it).
  return (pauses||[]).filter(p=>Date.parse(p.from)<e&&Date.parse(p.to??end)>s).map(p=>{const from=Math.max(s,Date.parse(p.from)),to=Math.min(e,Date.parse(p.to??end)),whole=p.to!=null&&from===Date.parse(p.from)&&to===Date.parse(p.to);
    return {from:new Date(from).toISOString(),to:new Date(to).toISOString(),...(whole&&Number.isFinite(p.walked)?{walked:p.walked}:{})};}).filter(p=>p.from<p.to);}

// Repeat the boundary fix so distance across a part boundary is preserved. Stable IDs make retries idempotent.
export function* recordingParts(rec){
  const limit=100000;
  if(rec.points.length<=limit){yield rec;return;}
  for(let start=0,part=1;start<rec.points.length-1;start+=limit-1,part++){
    const points=rec.points.slice(start,start+limit),first=start===0,last=start+points.length===rec.points.length;
    const startedAt=first?rec.startedAt:points[0].time,endedAt=last?rec.endedAt:points.at(-1).time;
    const suffix=' (part '+part+')';
    yield {...rec,id:rec.id+'-part-'+part,name:rec.name.slice(0,120-suffix.length)+suffix,points,startedAt,endedAt,pauses:clipPauses(rec.pauses,startedAt,endedAt)};
  }
}

/** Hikes of the same trail, each group newest first: hikes recorded against one saved route, and other hikes (Apple Health
 *  imports, unplanned walks) that start and finish in the same places (within 150 m) with a similar length (within 20%). */
export function hikeGroups(hikes){
  const when=a=>Date.parse(a.startedAt||a.endedAt||'')||0,near=(p,q)=>Math.hypot((p.lat-q.lat)*110540,(p.lng-q.lng)*111320*Math.cos(p.lat*Math.PI/180))<=150;
  const routed=new Map(),clusters=[];
  for(const a of hikes){if(!(a.points?.length>1))continue;
    if(a.routeId){const k=a.routeId;if(!routed.has(k))routed.set(k,[]);routed.get(k).push(a);continue;}
    const s=a.points[0],e=a.points.at(-1),d=a.distance||0;
    const c=clusters.find(([b])=>{const bd=b.distance||0;return near(s,b.points[0])&&near(e,b.points.at(-1))&&Math.min(d,bd)>=.8*Math.max(d,bd);});
    if(c)c.push(a);else clusters.push([a]);}
  return [...routed.values(),...clusters].map(g=>g.sort((x,y)=>when(y)-when(x)));}
// Drop an isolated detour reached and left above the speed limit. Keep the
// original fixes (timestamps and heights included) for callers fitting pace.
export function withoutGpsSpikes(points,maxSpeed=3,gap=(a,b)=>distance([a,b])){
  if(points.length<3)return points;
  const speed=(a,b)=>{const s=(Date.parse(b.time)-Date.parse(a.time))/1000;return Number.isFinite(s)?gap(a,b)/Math.max(1,Math.abs(s)):0;};
  const kept=[points[0]];
  for(let i=1;i<points.length-1;i++){const a=kept.at(-1),b=points[i],c=points[i+1];
    if(speed(a,b)>maxSpeed&&speed(b,c)>maxSpeed&&gap(a,c)<(gap(a,b)+gap(b,c))/2)continue;kept.push(b);}
  kept.push(points.at(-1));
  return kept;
}
/** A recorded track segment as drawn: GPS spikes dropped (a fix reached and left faster than `maxSpeed` m/s, off to one
 *  side of its neighbours), then eased with a Gaussian over neighbours about `sigma` metres along the track and rounded
 *  at the corners (one Chaikin pass). For drawing only: stored points, distances and stats never change. */
export function smoothTrack(points,{sigma=8,maxSpeed=3}={}){
  if(points.length<3)return points.map(p=>({lat:p.lat,lng:p.lng}));
  const kx=111320*Math.cos(points[0].lat*Math.PI/180),gap=(a,b)=>Math.hypot((a.lng-b.lng)*kx,(a.lat-b.lat)*110540);
  const kept=withoutGpsSpikes(points,maxSpeed,gap),n=kept.length,along=[0];for(let i=1;i<n;i++)along.push(along[i-1]+gap(kept[i-1],kept[i]));
  const eased=kept.map((p,i)=>{if(i===0||i===n-1)return {lat:p.lat,lng:p.lng};let w=0,lat=0,lng=0;
    for(let j=i;j>=0&&along[i]-along[j]<3*sigma;j--){const k=Math.exp(-((along[i]-along[j])**2)/(2*sigma*sigma));w+=k;lat+=k*kept[j].lat;lng+=k*kept[j].lng;}
    for(let j=i+1;j<n&&along[j]-along[i]<3*sigma;j++){const k=Math.exp(-((along[j]-along[i])**2)/(2*sigma*sigma));w+=k;lat+=k*kept[j].lat;lng+=k*kept[j].lng;}
    return {lat:lat/w,lng:lng/w};});
  if(n<3||n>20000)return eased;
  const round=[eased[0]];for(let i=0;i<n-1;i++){const a=eased[i],b=eased[i+1];
    if(i>0)round.push({lat:.75*a.lat+.25*b.lat,lng:.75*a.lng+.25*b.lng});if(i<n-2)round.push({lat:.25*a.lat+.75*b.lat,lng:.25*a.lng+.75*b.lng});}
  round.push(eased[n-1]);return round;
}
/** The Apple Watch recording of the same hike as `item` (one recorded on the iPhone or in the browser): a Health import
 *  with a GPS fix about every second (the Watch's Workout app; the phone records one every ~10 m), sharing at least 80%
 *  of both recordings' time and starting within 300 m. The best overlap wins. Null when there is none. */
export function watchTwin(item,hikes){
  if(!['ios','browser'].includes(item?.source)||!(item.points?.length>1))return null;
  const span=a=>[Date.parse(a.startedAt||a.points?.[0]?.time),Date.parse(a.endedAt||a.points?.at(-1)?.time)],[s,e]=span(item);if(!(e>s))return null;
  const near=(p,q)=>Math.hypot((p.lat-q.lat)*110540,(p.lng-q.lng)*111320*Math.cos(p.lat*Math.PI/180))<=300;
  const everySecond=h=>{const t=h.points.map(p=>Date.parse(p.time)).filter(Number.isFinite),dt=t.slice(1).map((x,i)=>x-t[i]).sort((a,b)=>a-b);return dt.length>0&&dt[dt.length>>1]<=2000;};
  let best=null,most=0;
  for(const h of hikes){if(h===item||h.id===item.id||h.source!=='healthkit'||h.sharedBy||!(h.points?.length>1))continue;const [hs,he]=span(h),shared=Math.min(e,he)-Math.max(s,hs);
    if(he>hs&&shared>=.8*(e-s)&&shared>=.8*(he-hs)&&shared>most&&near(h.points[0],item.points[0])&&everySecond(h)){best=h;most=shared;}}
  return best;
}
/** `item` with its track replaced by its Watch twin's: points, pauses, times and filled-in stretches; name, notes,
 *  route and everything else stay. (The phone cannot re-upload its old track over it: a recording uploads once.) */
export function withTwinTrack(item,twin,now=new Date()){
  // watchTrack names the Watch copy it came from, so the iPhone app drops that copy instead of offering to upload it again.
  const {assumed:_,updatedAt:__,editedBy:___,...rest}=item;
  return {...rest,elevationSource:twin.elevationSource??"terrain",points:twin.points,pauses:twin.pauses||[],startedAt:twin.startedAt||item.startedAt,endedAt:twin.endedAt||item.endedAt,...(twin.assumed?.length?{assumed:twin.assumed}:{}),trimmedAt:now.toISOString(),watchTrack:twin.id};
}
