// Live group hikes, the pure parts (shared with Node tests): command order, the pause maths on this device's clock,
// the position throttle, vitals, member status and how far someone is behind the lead.
import {distance} from './geo.js';

// SOS sending ships in a later build (2026-11-23): with this false no SOS can be sent from the web (no avatar
// hold, no SOS button, no hint, nothing posted to the app). Incoming SOS are still shown.
export const SOS_ENABLED=false;
export const STALE_MS=2*60000,POSITION_MS=5000,VITALS_FRESH_MS=2*60000;

// ---- Commands: seq rises by exactly 1. Apply the next one, drop what was applied, refetch after a gap. ----
export function classify(applied,command){
  const seq=command?.seq;if(!Number.isInteger(seq))return 'drop';
  return seq<=applied?'drop':seq===applied+1?'apply':'gap';
}
/** After a refetch or a (re)connect: the snapshot's commands after `applied`, oldest first, each once. */
export function catchUp(applied,hike){
  const seen=new Set();
  return (hike?.events||[]).filter(e=>Number.isInteger(e?.seq)&&e.seq>applied&&!seen.has(e.seq)&&seen.add(e.seq)).sort((a,b)=>a.seq-b.seq);
}

// ---- Server time on this device's clock ----
// `offset`: server time minus this device's time, measured when a snapshot arrives (its serverTime).
export const clockOffset=(serverTime,receivedAt)=>Number.isFinite(serverTime)?serverTime-receivedAt:0;
export const toLocal=(serverMs,offset)=>serverMs-(offset||0);

/** When a group pause starts on this recording (local ms): at the command's time, but never before the hike began,
 *  never inside an earlier pause and never in the future. Fixes recorded after it are kept and count as paused. */
export function pauseStart(at,{startedAt,pauses=[],now}){
  const floor=Math.max(Date.parse(startedAt)||-Infinity,...pauses.map(p=>Date.parse(p.to)).filter(Number.isFinite));
  return Math.min(now,Math.max(Number.isFinite(at)?at:now,floor));
}
/** When a group resume ends the open pause (local ms): at the command's time, never before the pause began nor in the future. */
export function resumeEnd(at,{from,now}){return Math.min(now,Math.max(Number.isFinite(at)?at:now,Date.parse(from)));}

// ---- Positions: at most one every 5 s. A refused one (429, offline) is dropped, never queued or retried. ----
export function positionGate(min=POSITION_MS){
  let last=-Infinity;
  return {ready:now=>now-last>=min,sent:now=>{last=now;},reset:()=>{last=-Infinity;}};
}

/** Vitals from recorder numbers (metres, ms), in the API's units and ranges; anything unknown is left out. */
export function vitalsFrom({distance:d,elevation,movingMs,pace,heartRate}={}){
  const v={};
  if(Number.isFinite(d)&&d>=0)v.distance=Math.min(2e6,Math.round(d));
  if(Number.isFinite(elevation)&&elevation>=-1000&&elevation<=10000)v.elevation=Math.round(elevation);
  const p=Number.isFinite(pace)?pace:Number.isFinite(d)&&d>=50&&movingMs>0?movingMs/1000/(d/1000):NaN;
  if(Number.isFinite(p)&&p>0&&p<=86400)v.pace=Math.round(p);
  if(Number.isFinite(heartRate)&&heartRate>=20&&heartRate<=260)v.heartRate=Math.round(heartRate);
  return v;
}

// ---- People ----
export function initials(name){
  const words=String(name||'?').replace(/@.*/,'').split(/[\s._-]+/).filter(Boolean);
  const s=words.length>1?words[0][0]+words[1][0]:(words[0]||'?').slice(0,2);
  return s.toUpperCase();
}
export const vitalsFresh=(m,now)=>!!m?.vitals&&Number.isFinite(m.vitalsAt)&&now-m.vitalsAt<=VITALS_FRESH_MS;
/** Moving time of the group's hike (ms) at server time `now`. */
export function hikeElapsed(hike,now){
  if(!hike?.startedAt)return 0;
  const end=hike.state==='paused'&&hike.pausedAt?hike.pausedAt:hike.state==='ended'?hike.startedAt:now;
  return Math.max(0,end-hike.startedAt-(hike.pausedMs||0));
}

// ---- Join codes: a bare token, or a join link from this same server (any other origin is refused) ----
export function joinToken(text,origin){
  const s=String(text??'').trim();if(/^[0-9a-f]{64}$/.test(s))return s;
  let u;try{u=new URL(s);}catch{return null;}
  if(u.origin!==origin)return null;
  return u.hash.match(/^#group-join=([0-9a-f]{64})$/)?.[1]??null;
}
/** Where a group pause starts on a recording that joins (or first sees) a group already paused: never before joining,
 *  so what was walked before then stays walked. Commands that arrive later use their own server time. */
export const joinPauseAt=(pausedAtLocal,joinedAt)=>Math.max(Number.isFinite(pausedAtLocal)?pausedAtLocal:joinedAt,joinedAt);
/** A group resume ends only an open pause the group started, never one the hiker made. */
export const groupMayResume=pause=>!!pause&&pause.to==null&&pause.group===true;

// ---- How far behind the lead: along the route when both are on it, else in a straight line ----
const R=6371008.8,rad=Math.PI/180;
/** Distance along `route` (points) to the closest place to `p`, and how far `p` is from the route (metres). */
export function alongRoute(route,p){
  let best={along:0,off:Infinity},run=0;
  for(let i=1;i<route.length;i++){
    const a=route[i-1],b=route[i],k=Math.cos(((a.lat+b.lat)/2)*rad),ax=a.lng*k,ay=a.lat,bx=b.lng*k,by=b.lat,px=p.lng*k,py=p.lat;
    const dx=bx-ax,dy=by-ay,len2=dx*dx+dy*dy,t=len2?Math.max(0,Math.min(1,((px-ax)*dx+(py-ay)*dy)/len2)):0;
    const off=Math.hypot(px-(ax+dx*t),py-(ay+dy*t))*rad*R,seg=distance([a,b]);
    if(off<best.off)best={along:run+seg*t,off};run+=seg;
  }
  return best;
}
/** {metres, along}: positive metres = `me` is behind `lead`. Along the route when both are within `near` of it. */
export function behindLead(route,me,lead,near=250){
  if(!me||!lead)return null;
  if(route?.length>1){const a=alongRoute(route,me),b=alongRoute(route,lead);if(a.off<=near&&b.off<=near)return {metres:b.along-a.along,along:true};}
  return {metres:distance([me,lead]),along:false};
}

// ---- Signals (regroup, SOS): their own seq. A hello resets the baseline (the counter starts again after a server
// restart); any other snapshot moves it only forward, and an older one's regroup and SOS are not taken. ----
/** The signal seq to keep after a snapshot, or null when the snapshot is older than what was already applied. */
/** Signal order across server starts: (epoch, signalSeq). cur: {epoch, seq} (epoch null before any is known); snap:
 *  a snapshot's {epoch, signalSeq}. The new {epoch, seq} to keep, or null when the snapshot is older than what was
 *  applied: an older epoch never overrides a newer boot's state, whatever kind of snapshot it is. Without epochs (an
 *  older server) it is signalBaseline. */
export function signalOrder(cur,snap,hello){
  const e=snap?.epoch,seq=snap?.signalSeq;
  if(!Number.isInteger(e)||!Number.isInteger(cur?.epoch)){const b=signalBaseline(cur?.seq??0,seq,hello||!Number.isInteger(cur?.epoch)&&Number.isInteger(e));return b===null?null:{epoch:Number.isInteger(e)?e:cur?.epoch??null,seq:b};}
  if(e<cur.epoch)return null;
  if(e>cur.epoch)return {epoch:e,seq:Number.isInteger(seq)?seq:0};
  return Number.isInteger(seq)&&seq>=cur.seq?{epoch:e,seq}:null;
}
/** A live signal against the applied (epoch, seq): 'drop' (older epoch, or seq already applied), 'apply', or 'gap'
 *  (a newer epoch or a missing seq: refetch). */
export function classifySignal(cur,signal){
  const e=signal?.epoch;
  if(Number.isInteger(e)&&Number.isInteger(cur?.epoch)){if(e<cur.epoch)return 'drop';if(e>cur.epoch)return 'gap';}
  return classify(cur?.seq??0,signal);
}
export function signalBaseline(current,snapSeq,hello){
  if(!Number.isInteger(snapSeq))return hello?0:null;
  return hello||snapSeq>=current?snapSeq:null;
}

// ---- Pucks within `radius` px of each other share a count bubble; one with `alone` (an SOS) is never hidden in one ----
/** points: [{id,x,y,alone?}] in screen px → [{ids,x,y}], each id once; the first point of a cluster is its seed. */
export function clusterPoints(points,radius=25){
  const out=[],used=new Set(),r2=radius*radius;
  for(const p of points){if(used.has(p.id))continue;used.add(p.id);const c={ids:[p.id],x:p.x,y:p.y};
    if(!p.alone)for(const q of points)if(!used.has(q.id)&&!q.alone&&(q.x-p.x)**2+(q.y-p.y)**2<=r2){used.add(q.id);c.ids.push(q.id);}
    if(c.ids.length>1){const ps=points.filter(q=>c.ids.includes(q.id));c.x=ps.reduce((n,q)=>n+q.x,0)/ps.length;c.y=ps.reduce((n,q)=>n+q.y,0)/ps.length;}
    out.push(c);}
  return out;
}
/** A spread-out cluster: n offsets (px) on a circle wide enough for 44 px targets, starting at the top. */
export function spiderOffsets(n,gap=48){
  const r=Math.max(40,n*gap/(2*Math.PI));
  return Array.from({length:n},(_,i)=>{const a=-Math.PI/2+i*2*Math.PI/n;return {dx:Math.round(r*Math.cos(a)),dy:Math.round(r*Math.sin(a))};});
}

// ---- Sweep and separation ----
/** Auto sweep: whoever is furthest behind the lead (along the route when there is one). Null without positions. */
export function autoSweep(members,route,leadLogin){
  const lead=members.find(m=>m.login===leadLogin)?.position;if(!lead)return null;
  let best=null;
  for(const m of members){if(m.login===leadLogin||!m.position)continue;const b=behindLead(route,m.position,lead);if(b&&(!best||b.metres>best.metres))best={login:m.login,metres:b.metres};}
  return best?.login??null;
}
export const SEPARATION_EVERY=5*60000;
export const MAX_ACCURACY=100;
const usable=m=>!!m?.lastSeen&&!!m.position&&Number.isFinite(m.position.accuracy)&&m.position.accuracy<=MAX_ACCURACY;
/** How far `m` is behind the lead (the sweep's reference point). {known:false, why} when either was never seen, or
 *  their fix is unknown or worse than 100 m; else {known:true, metres, along, accuracy (both fixes' error, m),
 *  sure (metres behind even if both fixes are off by their full accuracy)}. */
export function separationOf(route,m,lead){
  if(!m?.lastSeen||!m.position)return {known:false,why:'never seen'};
  if(!lead?.lastSeen||!lead.position)return {known:false,why:'lead never seen'};
  if(!usable(m)||!usable(lead))return {known:false,why:'location too rough'};
  const b=behindLead(route,m.position,lead.position),accuracy=m.position.accuracy+lead.position.accuracy;
  return {known:true,metres:b.metres,along:b.along,accuracy,sure:b.metres-accuracy};
}
/** Members surely more than `threshold` m behind the lead (even allowing for both fixes' accuracy), each at most once per
 *  `every` (`last`: login → time of the last alert, updated here). Never for someone never seen or seen only with a fix
 *  worse than 100 m, nor anyone `skip`ped (stale). */
export function separationAlerts({members,lead,route,threshold,now,last,every=SEPARATION_EVERY,skip=()=>false}){
  const leader=members.find(m=>m.login===lead),out=[];if(!leader||!(threshold>0))return out;
  for(const m of members){if(m.login===lead||skip(m))continue;
    const b=separationOf(route,m,leader);if(!b.known||b.sure<=threshold)continue;
    if(now-(last.get(m.login)??-Infinity)<every)continue;
    last.set(m.login,now);out.push({login:m.login,name:m.name,metres:b.metres,along:b.along,accuracy:b.accuracy});}
  return out;
}
/** A member's recorder as they reported it ('recording', 'paused', 'idle'), 'stale' after staleAfter without contact,
 *  or 'unconfirmed' when nothing says (the group's state is not proof that their phone records). */
export function memberRecorder(m,now,staleAfter=STALE_MS){
  if(m?.lastSeen&&now-m.lastSeen>staleAfter)return 'stale';
  const r=m?.recorder;return r==='running'||r==='recording'?'recording':r==='paused'?'paused':r==='idle'?'idle':'unconfirmed';
}
/** Whether a clear signal removes this active SOS or regroup point: a clear names the seq it cleared. */
/** The same incident: by its id when both have one (an id never repeats; seq starts again after a server restart),
 *  else by seq. */
export const sameIncident=(active,id,seq)=>!!active&&(typeof id==='string'&&typeof active.id==='string'?id===active.id:!Number.isInteger(seq)||seq===active.seq);
export const clearMatches=(active,signal)=>sameIncident(active,signal?.id,signal?.cleared);
/** "location 3 min old" for a fix time (server ms); without one, it is only the last known position. */
export const fixAge=(fixAt,now)=>Number.isFinite(fixAt)?(now-fixAt<60000?'location under a minute old':`location ${Math.round((now-fixAt)/60000)} min old`):'last known position (time unknown)';
/** The fix time an SOS or position may carry (this device's ms): the fix's own time, and none once it is 9.5 min old
 *  (the server takes 10) or when its time is not known. Never a stand-in such as when the server last heard from us. */
export const sendableFixAt=(fixAt,now)=>Number.isFinite(fixAt)&&now-fixAt<9.5*60000?Math.min(now,fixAt):null;

// ---- Who can still be reached (the offline footer) ----
/** {reachable, total, stale:[login], oldest (ms since the oldest synced member state, or null)} for everyone but `me`. */
export function reachability(members,me,now,staleAfter=STALE_MS){
  const others=members.filter(m=>m.login!==me),seen=others.filter(m=>m.lastSeen);
  const stale=seen.filter(m=>now-m.lastSeen>staleAfter).map(m=>m.login);
  return {reachable:seen.length-stale.length,total:others.length,stale,oldest:seen.length?Math.max(...seen.map(m=>now-m.lastSeen)):null};
}
/** Positions on the map can't be trusted: the stream is down, or most of those who were sharing went quiet. */
export const positionsUnverified=({streamDown,reach})=>!!streamDown||(reach.stale.length>0&&reach.stale.length*2>reach.reachable+reach.stale.length);

// ---- Turnaround and sunset ----
/** The next time this device's clock shows hh:mm (local), at least a minute from now: within 24 h. */
export function nextClockTime(hhmm,now){
  const m=String(hhmm||'').match(/^(\d{1,2}):(\d{2})$/);if(!m||+m[1]>23||+m[2]>59)return null;
  const d=new Date(now);d.setHours(+m[1],+m[2],0,0);let t=d.getTime();
  if(t<=now+60000){d.setDate(d.getDate()+1);d.setHours(+m[1],+m[2],0,0);t=d.getTime();}
  return t;
}
/** The countdown chip: the turnaround time or sunset, whichever comes first (sunset only within `sunsetWindow`).
 *  level: 'ok', 'amber' (under 30 min), 'red' (under 10 min) or 'past'. Null when there is nothing to count down to. */
export function countdownChoice({turnaround,sunset,now,sunsetWindow=3*3600000,amber=30*60000,red=10*60000}){
  const c=[];
  if(Number.isFinite(turnaround))c.push({kind:'turnaround',at:turnaround});
  if(Number.isFinite(sunset)&&sunset>=now&&sunset-now<=sunsetWindow)c.push({kind:'sunset',at:sunset});
  if(!c.length)return null;
  const pick=c.sort((a,b)=>a.at-b.at)[0],left=pick.at-now;
  return {...pick,left,level:left<=0?'past':left<red?'red':left<amber?'amber':'ok'};
}
// Sunset (the upper limb at -0.833°, no terrain horizon), after the SunCalc formulas; NaN where the sun does not set.
const J1970=2440588,J2000=2451545,DAY=864e5,TILT=rad*23.4397;
function sunsetOn(ms,lat,lng){
  const lw=rad*-lng,phi=rad*lat,d=ms/DAY-.5+J1970-J2000,n=Math.round(d-.0009-lw/(2*Math.PI)),ds=.0009+lw/(2*Math.PI)+n;
  const M=rad*(357.5291+.98560028*ds),L=M+rad*(1.9148*Math.sin(M)+.02*Math.sin(2*M)+.0003*Math.sin(3*M))+rad*102.9372+Math.PI;
  const dec=Math.asin(Math.sin(TILT)*Math.sin(L)),w=Math.acos((Math.sin(-.833*rad)-Math.sin(phi)*Math.sin(dec))/(Math.cos(phi)*Math.cos(dec)));
  const J=J2000+.0009+(w+lw)/(2*Math.PI)+n+.0053*Math.sin(M)-.0069*Math.sin(2*L);
  return (J+.5-J1970)*DAY;
}
/** The next sunset at or after `now` (epoch ms) at lat/lng; NaN in polar day or night. */
export function nextSunset(now,lat,lng){
  if(!Number.isFinite(lat)||!Number.isFinite(lng))return NaN;
  for(let k=0;k<3;k++){const t=sunsetOn(now+k*DAY,lat,lng);if(Number.isFinite(t)&&t>=now)return t;}
  return NaN;
}

// ---- SOS acknowledgements ("Seen") and the recorder state a position reports ----
/** Adds an sos-ack signal to that SOS (only when it names this SOS's seq, once per person). True when it was added. */
export function applyAck(sos,signal){
  if(!sos||!signal||!sameIncident(sos,signal.id,signal.sos)||typeof signal.ackedBy!=='string')return false;
  sos.ackedBy=Array.isArray(sos.ackedBy)?sos.ackedBy:[];if(sos.ackedBy.some(a=>a.login===signal.ackedBy))return false;
  sos.ackedBy.push({login:signal.ackedBy,name:signal.ackedByName||signal.ackedBy});return true;
}
export const seenBy=sos=>sos?.ackedBy?.length?`Seen by ${sos.ackedBy.map(a=>a.name||a.login).join(', ')}.`:'Not seen by anyone yet.';
/** What this device's recorder reports with a position: 'running', 'paused' or 'idle' (stopped, saving: idle). */
export const recorderReport=state=>state==='running'||state==='paused'?state:'idle';

// ---- Catching up on missed commands: a pause and its resume, both in the past, are one completed interval ----
/** Missed commands (seq order) → steps: {interval:{from,to,seq}} for a pause followed by its resume, else {command}. */
export function replaySteps(missed){
  const out=[];
  for(let i=0;i<missed.length;i++){const c=missed[i],n=missed[i+1];
    if(c.type==='pause'&&n?.type==='resume'&&n.at>=c.at){out.push({interval:{from:c.at,to:n.at,seq:n.seq,pause:c,resume:n}});i++;}
    else out.push({command:c});}
  return out;
}
/** A completed past pause [from, to] (ms) added to a recording's pauses ([{from, to?}] ISO): clipped to the recording
 *  (startedAt to now), never over a pause already there (only the uncovered parts are added), sorted. Unchanged
 *  when nothing is left. */
export function insertInterval(pauses,{from,to},{startedAt,now}){
  let a=Math.max(from,Date.parse(startedAt)||-Infinity),b=Math.min(to,now);const list=(pauses||[]).map(p=>({...p}));
  if(!(b>a))return list;
  let parts=[[a,b]];
  for(const p of list){const pf=Date.parse(p.from),pt=p.to?Date.parse(p.to):Infinity;
    parts=parts.flatMap(([x,y])=>pt<=x||pf>=y?[[x,y]]:[[x,Math.min(y,pf)],[Math.max(x,pt),y]].filter(([u,v])=>v>u));}
  for(const [x,y] of parts)list.push({from:new Date(x).toISOString(),to:new Date(y).toISOString()});
  return list.sort((p,q)=>Date.parse(p.from)-Date.parse(q.from));
}
// ---- A leave that has not reached the server yet survives a reload and is retried until the server confirms ----
// One slot per (origin, login), so two accounts on one origin each keep their own. Only for a known login: an empty or
// unknown one is never stored, read or sent.
export const LEAVE_KEY='route-crafter-group-leave',LEAVES_KEY='route-crafter-group-leaves';
const leaveSlot=(origin,login)=>JSON.stringify([origin,login]);
const knownLogin=l=>typeof l==='string'&&l.trim()!=='';
/** All pending leaves {slot: {id, at}}. An entry in the older single slot moves here only when it names its login; one
 *  from before logins were stored (b72c1f4) is dropped unsent: whose it was cannot be known. */
export function readLeaves(storage){
  let all={};try{const v=JSON.parse(storage.getItem(LEAVES_KEY));if(v&&typeof v==='object'&&!Array.isArray(v))all=v;}catch{}
  try{const old=storage.getItem(LEAVE_KEY);if(old!==null){let v=null;try{v=JSON.parse(old);}catch{}
    if(v&&typeof v.id==='string'&&typeof v.origin==='string'&&knownLogin(v.login)){const k=leaveSlot(v.origin,v.login);
      if(!all[k]){all[k]={id:v.id,at:v.at||0};storage.setItem(LEAVES_KEY,JSON.stringify(all));}}
    storage.removeItem?.(LEAVE_KEY);}}catch{}
  return all;
}
/** The pending leave of this login on this origin ({id, login, origin, at}), or null. */
export function pendingLeave(storage,origin,login){
  if(!knownLogin(login))return null;const v=readLeaves(storage)[leaveSlot(origin,login)];
  return v&&typeof v.id==='string'?{id:v.id,login,origin,at:v.at}:null;
}
/** Keeps a leave for this login (never for an empty one). True when stored. */
export function putLeave(storage,origin,login,id){
  if(!knownLogin(login)||typeof id!=='string')return false;
  try{const all=readLeaves(storage);all[leaveSlot(origin,login)]={id,at:Date.now()};storage.setItem(LEAVES_KEY,JSON.stringify(all));return true;}catch{return false;}
}
/** Drops this login's leave for that group (another group's, or another login's, stays). */
export function dropLeave(storage,origin,login,id){
  if(!knownLogin(login))return;
  try{const all=readLeaves(storage),k=leaveSlot(origin,login);if(all[k]?.id===id){delete all[k];storage.setItem(LEAVES_KEY,JSON.stringify(all));}}catch{}
}
/** A member's shared position next to their SOS marker: 'latest' when its fix is newer than the SOS's, 'previous' when
 *  older, 'shared' (the last shared position) when either fix time is unknown or they are the same. */
export function positionOrder(reportedFixAt,sosFixAt){
  if(!Number.isFinite(reportedFixAt)||!Number.isFinite(sosFixAt)||reportedFixAt===sosFixAt)return 'shared';
  return reportedFixAt>sosFixAt?'latest':'previous';
}
/** The sender's own SOS after a snapshot (the truth). mine: my active SOS in it, if any; incident: the id of the one I
 *  sent, when known (a different incident is not mine). The next phase: 'received', 'cleared' (it was, and is no
 *  longer), 'drop' (an unconfirmed send: the snapshot settles it), or the phase unchanged. */
export function senderPhase(phase,incident,mine){
  const active=!!mine&&(!incident||!mine.id||mine.id===incident);
  if(phase==='received'||phase==='checking')return active?'received':'cleared';
  if(phase==='native'||phase==='handing')return active?'received':phase;
  if(phase==='unconfirmed')return 'drop';
  return phase;
}

export function groupCapacity(group){
  const memberReason=group.members.length>=30?'This group has 30 members. A member must leave before someone else can join.':'';
  const inviteReason=memberReason||((group.invites||[]).length>=30?'Cancel an open invitation before inviting another person.':'');
  return {memberReason,inviteReason};
}
