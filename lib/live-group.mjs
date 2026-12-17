// Live group hikes: a lead (e.g. a hiking guide) and up to 30 server members walking together. Everyone in the group
// sees everyone's position; vitals (heart rate, pace, distance, elevation) only from members who opted in. The lead
// decides whether only they or anyone may start, pause and resume the hike for everyone.
//
// API CONTRACT (slices B web and C iOS build against this). All routes are under /api/live-groups, authenticated like
// every other /api route; each request checks the login is still an allowed server member. Errors are
// {error:"message"} with 400 (bad input), 403 (not allowed: not the lead, control mode), 404 (no such group, or you
// are not in it: a group you are not in is never described), 409 (conflict: already in another group, group full),
// 410 (the group has ended), 429 (position sent too soon, too many streams/groups/tokens).
// POST/PUT routes marked with a {body} need a JSON body (send {} when every field is optional); the others take none.
//
//   POST   /api/live-groups                     {name?, control?:'lead'|'anyone'}  → Snapshot   (you are the lead)
//   GET    /api/live-groups/mine                → {group:Snapshot|null, invites:[Invite]}
//   GET    /api/live-groups/:id                 → Snapshot (members only; an ended group in its grace period has
//                                                 hike.state 'ended' and no positions)
//   POST   /api/live-groups/:id/invites         {login}           → Snapshot   (lead; server members only)
//   DELETE /api/live-groups/:id/invites/:login                    → Snapshot   (lead)
//   POST   /api/live-groups/:id/accept                            → Snapshot   (invitee)
//   POST   /api/live-groups/:id/decline                           → {ok:true}  (invitee)
//   DELETE /api/live-groups/:id/members/:login                    → Snapshot   (lead; their streams close with
//                                                                   'access'; they cannot rejoin, by code or
//                                                                   invitation, until the lead invites them again)
//   POST   /api/live-groups/:id/join-tokens                       → {id, token, expires, url:'/#group-join=<token>'}
//                                                                   (lead; valid 15 min; at most 5 at once; the
//                                                                   token travels in the fragment, never to a server log)
//   DELETE /api/live-groups/:id/join-tokens/:tokenId              → {ok:true}  (lead)
//   POST   /api/live-groups/join                {token}           → Snapshot   (any server member not removed by the
//                                                                   lead, else 403; idempotent)
//   PUT    /api/live-groups/:id/control         {control}         → Snapshot   (lead)
//   POST   /api/live-groups/:id/command         {type, commandId?, ...}: the group's command bus. Every type takes an
//                                                optional commandId ([A-Za-z0-9_-]{1,64}); the same id with the same
//                                                type from the same person again is answered with duplicate:true and
//                                                NOT broadcast; the same id with a different type is 400. Each
//                                                person's last 10 ids (and, for start/pause/resume, the hike's last
//                                                50) are remembered. Unknown fields are 400. Rate limits belong to
//                                                the sign-in in that group. Leaving and rejoining does not reset them.
//                                                Every answer (duplicates too) also carries serverTime, epoch and
//                                                bootId. Receipts for sos, sos-clear, sos-ack, regroup and
//                                                regroup-clear also carry the incident id (the one raised, or the one
//                                                named), active (is that incident still active right now), signalSeq
//                                                (the latest) and, for sos, the stored lat, lng and fixAt. A retried
//                                                sos whose incident was since cleared or replaced answers
//                                                {duplicate:true, id:<the original>, active:false, ...}.
//                                                Types:
//     {type:'start'|'pause'|'resume'}            → {...Command, duplicate:false}, or for a repeated commandId or a
//                                                  no-op (pause while paused) {seq:<current>, type:<requested>,
//                                                  state:<current>, duplicate:true}. Lead only, or anyone if control
//                                                  is 'anyone'. pause/resume before the start is 409; more than one
//                                                  new start/pause/resume per member every 2 s is 429.
//     {type:'regroup', lat, lng, note?}          → {...Signal, duplicate:false}. Lead only, or anyone if control is
//                                                  'anyone'. note: plain text, at most 80 characters; no line breaks,
//                                                  control, format (zero-width, direction marks, tags) or lone
//                                                  surrogate characters (Unicode Cc, Cf, Cs); kept verbatim, never HTML (render it as text).
//                                                  Replaces any earlier regroup point; lasts 2 h (Snapshot regroup).
//     {type:'regroup-clear', id, seq?}           → {...Signal, duplicate:false}; same permission. id (required):
//                                                  the regroup point's incident id; only that point is cleared (a
//                                                  newer one stays). seq is still accepted but id decides: seq resets
//                                                  on a restart, id never repeats. Nothing (matching) to clear: {seq:<current signalSeq>,
//                                                  type, duplicate:true}, not broadcast; its commandId is remembered
//                                                  like any other, so a late retry never clears a newer point.
//                                                  regroup: one per member every 2 s, else 429. regroup-clear is not
//                                                  rate-limited (it only acts when there is a point to clear).
//     {type:'sos', lat, lng, accuracy?, fixAt?}  → {...Signal, duplicate:false}. fixAt: when the phone got that fix,
//                                                  ISO 8601 with a time zone or epoch ms, at most 10 min old (up to
//                                                  30 s in the future is taken as now: clock skew); else 400. Sent
//                                                  on as epoch ms, or null. Any member, whatever the control
//                                                  mode or hike state. At most one per member every 10 s (its own
//                                                  limit, not the 2 s one), else 429. A new SOS from the same person
//                                                  replaces their earlier one. Always carries a position (whatever the
//                                                  vitals opt-in), never vitals.
//     {type:'sos-clear', login, id, seq?}        → {...Signal, duplicate:false}. Only the sender or the lead, else
//                                                  403. id (required): the SOS's incident id; only that SOS is
//                                                  cleared (a newer SOS from the same person stays; seq, if sent, is
//                                                  checked for form only, id decides). No (matching)
//                                                  active SOS: duplicate:true, not broadcast, id remembered.
//                                                  Not rate-limited (it only acts when there is an SOS to clear).
//                                                  Clearing an SOS removes its acknowledgements with it.
//     {type:'sos-ack', login, id, seq?}          → {...Signal, duplicate:false}. "I've seen it": any member except the
//                                                  SOS sender (403), for that person's active SOS with that incident
//                                                  id (required; seq, if sent, is checked for form only). Not
//                                                  that SOS (cleared, replaced) or already acknowledged by you:
//                                                  duplicate:true, not broadcast. No rate limit: each member can
//                                                  acknowledge each SOS once, and an SOS keeps at most 30.
//     {type:'turnaround', at:ISO|null}           → {type, duplicate, group:Snapshot}. Lead only. at: ISO 8601 with Z
//                                                  or an offset, in the future and at most 24 h ahead; null clears it.
//                                                  A change broadcasts 'group'. One per lead every 2 s, else 429.
//     {type:'sweep', login?:string|null, threshold?:number}
//                                                → {type, duplicate, group:Snapshot}. Lead only. login: a member of
//                                                  the group, or null for auto (whoever is last along the route,
//                                                  worked out by each client). threshold: separation alert in metres,
//                                                  50-5000 (default 500). Send at least one. A change broadcasts
//                                                  'group'. One per lead every 2 s, else 429.
//   POST   /api/live-groups/:id/position        {lat, lng, alt?, accuracy?, heading?, speed?, vitals?:{heartRate?,
//                                                pace?, distance?, elevation?}, recorder?:'running'|'paused'|'idle',
//                                                fixAt?}  → {ok:true, vitals:boolean}
//                                                (at most one every 5 s per member, else 429; vitals are dropped
//                                                unless you opted in; the answer says whether they were kept.
//                                                recorder: your own recorder's state; a position without it makes it
//                                                unknown (null). fixAt: when the phone got this fix, as for an SOS:
//                                                ISO with a time zone or epoch ms, at most 10 min old, up to 30 s
//                                                ahead taken as now; else 400. Without it, fixAt is null. fixAt (here
//                                                and on an SOS) must be on the SERVER's clock: work out your offset
//                                                from serverTime, which every answer carries. The answer is
//                                                {ok, vitals, serverTime, epoch, bootId})
//   PUT    /api/live-groups/:id/vitals          {share:boolean}   → Snapshot   (your own opt-in; off by default)
//   POST   /api/live-groups/:id/leave                             → {ok:true}  (a leaving lead hands the lead to the
//                                                                   earliest-joined member, or ends the group)
//   POST   /api/live-groups/:id/end                               → {ok:true}  (lead)
//   POST   /api/live-groups/:id/lead            {login}           → Snapshot   (lead; to a current member. Any
//                                                                   hand-over, this or a leaving lead's, ends the
//                                                                   old lead's join codes and pending invitations)
//   GET    /api/live-groups/:id/live?client=<8-64 [A-Za-z0-9_-]>  → text/event-stream (members only)
//
// Units: lat/lng degrees; alt and elevation metres; accuracy metres; heading degrees 0-360; speed m/s; heartRate bpm;
// pace seconds per km; distance metres. Times are server epoch milliseconds.
//
// Server epoch: bootId is random per server start; epoch is a counter stored in the database and raised by 1 at every
// start. Both are in every Snapshot, every SSE event's data and every command/position answer. Order signals by
// (epoch, signalSeq): drop anything from an older epoch than the newest you have seen, and within one epoch drop a
// signalSeq at or below the last you applied. A newer epoch replaces everything: refetch GET /:id.
//
// Snapshot: {id, name, lead, leadName, control, createdAt, endedAt|null, bootId, epoch, serverTime (the server's now: compare it with
//   each member's lastSeen for the age of the oldest sync), staleAfter (120000: a member is stale after that long without
//   a position), signalSeq (the latest Signal seq), turnaround:{at, by, byName, setAt}|null, sweep:{login|null,
//   threshold}, regroup:{id, seq, lat, lng, note|null, at, by, byName, expires}|null (null once 2 h old),
//   sos:[{id, seq, login, name, lat, lng, accuracy|null, fixAt|null, at, ackedBy:[{login, name}]}] (active SOS, at most
//   one per member; ackedBy in the order they acknowledged, at most 30),
//   hike:{state:'idle'|'running'|'paused'|'ended', seq, startedAt|null, pausedAt|null (while paused), pausedMs (total of
//         finished pauses), events:[Command] (the latest 500; use startedAt/pausedAt/pausedMs for elapsed time)},
//   members:[{login, name, color, lead, joinedAt, sharesVitals, lastSeen|null, stale, position|null, vitals|null,
//             vitalsAt|null (server time those vitals arrived), fixAt|null (when the phone got that position),
//             recorder:'running'|'paused'|'idle'|null (null: unknown), recorderAt|null (server time it was reported)}],
//   invites:[{login, name, at}]}
// Command: {seq, type:'start'|'pause'|'resume', at, by, byName, state}
// Signal: {seq, type:'regroup'|'regroup-clear'|'sos'|'sos-clear'|'sos-ack', priority:'sos'|'normal', at, by, byName,
//   and for sos-ack: login (whose SOS), id (the SOS's incident id), sos (its seq), ackedBy, ackedByName; for
//   regroup: id, lat, lng, note|null, expires; sos: id, login, lat, lng, accuracy|null, fixAt|null (anchor the SOS
//   marker at lat/lng; fixAt says how old that fix is); sos-clear: login, id, cleared (the cleared SOS's seq);
//   regroup-clear: id, cleared (the cleared point's seq)}. id: a random 32-hex incident id made when the SOS or regroup
//   point is raised, unique across restarts; clears and acks name it. Signal seq is its own
//   counter (signals never move Command seq); it rises by 1 per signal and starts again at a new epoch (server start),
//   so order by (epoch, signalSeq) and take signalSeq from every hello as the baseline for its epoch.
// Invite (in /mine): {id, name, lead, leadName, at, members}
//
// SSE events (each data is a JSON object, and every one, gone included, also carries bootId and epoch):
//   hello    Snapshot, on connect
//   group    Snapshot, after any change to members, invites, lead, control mode or a vitals opt-in
//   command  Command: seq rises by exactly 1 per command. Apply in seq order; drop any seq you already applied; after a
//            gap, refetch GET /:id.
//   position {login, position:{lat,lng,alt,accuracy,heading,speed}, vitals|null, fixAt|null, recorder|null, lastSeen,
//            serverTime}: vitals only when they came with this position (from a member who opted in); otherwise null
//   signal   Signal: regroup points and SOS, at once to every member (the sender too). priority 'sos' for an SOS;
//            sos-ack is 'sos' too; sos-clear and regroup-clear are 'normal'. On a seq gap, refetch GET /:id (its regroup and sos are the truth)
//   stale    {login, lastSeen}: no update from that member for over 2 minutes (a later position clears it)
//   ended    {at, by, reason:'ended'|'inactive'|'expired'}: then the stream closes. by is null unless the lead ended
//            it. 'inactive': no member activity for 5 h while the hike is idle, or for 24 h once it has started
//            (running or paused). Activity is any request from a member of the group (a position, a command, a GET,
//            joining) and every open, live stream (checked every 30 s). 'expired': 48 h after the group was created,
//            whatever the activity, so a forgotten tab never keeps a group alive. Either way the group ends as if the
//            lead had ended it, and is removed after the same grace period
//   gone     {reason:'ended'|'left'|'access'|'closed'}: the stream is closing; 'left' after you leave, 'access' when you
//            are no longer in the group or no longer a server member. Do not reconnect after 'ended' or 'left'.
//
// Positions, vitals, regroup points and SOS alerts are kept in memory only, never stored, and sent only to members of
// that group; they are dropped when the group ends, and a member's SOS goes when they leave or are removed. The group
// itself (members, invites, control mode, hike state and seq, turnaround time, sweep settings) is stored so a restart
// mid-hike loses nothing else. A restart starts each group's inactivity clock again (the 48 h limit carries on), and
// clears the rate limits and remembered signal command ids, which are memory only.
import {createHash,randomBytes} from 'node:crypto';
import {Live} from './live.mjs';

const MAX_MEMBERS=30,MAX_INVITES=30,MAX_TOKENS=5,MAX_GROUPS=200,MAX_EVENTS=500,MAX_COMMAND_IDS=50,MAX_NAME=80;
const TOKEN_TTL=15*60000,STALE=2*60000,THROTTLE=4500,COMMAND_GAP=2000,GRACE=5*60000;
const INACTIVE_IDLE=5*3600000,INACTIVE_HIKING=24*3600000,MAX_LIFE=48*3600000,MAX_IDS_PER_MEMBER=10,REGROUP_TTL=2*3600000,SOS_GAP=10000,TURNAROUND_MAX=24*3600000,MAX_NOTE=80,SWEEP_DEFAULT=500;
// Command bus types beyond start/pause/resume: the fields each may carry, and the rate-limit slot it uses (clears have
// none: each acts only when there is something to clear, so they are bounded by the regroups and SOS sent).
const SIGNALS={__proto__:null,regroup:{keys:['lat','lng','note'],slot:'regroup'},'regroup-clear':{keys:['id','seq'],slot:null},
  sos:{keys:['lat','lng','accuracy','fixAt'],slot:'sos'},'sos-clear':{keys:['login','id','seq'],slot:null},
  'sos-ack':{keys:['login','id','seq'],slot:null},
  turnaround:{keys:['at'],slot:'turnaround'},sweep:{keys:['login','threshold'],slot:'sweep'}};
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const newMember=(login,joinedAt,sharesVitals=false)=>({login,joinedAt,sharesVitals,position:null,vitals:null,vitalsAt:null,lastSeen:null,stale:false,fixAt:null,recorder:null,recorderAt:null});
const RECORDER=['running','paused','idle'],MAX_ACKS=30;
const NEXT={__proto__:null,start:['idle','running'],pause:['running','paused'],resume:['paused','running']};
const hash=t=>createHash('sha256').update(t).digest('hex');
const fail=(status,message)=>Object.assign(Error(message),{status});
const num=(x,lo,hi)=>typeof x==='number'&&Number.isFinite(x)&&x>=lo&&x<=hi;
// Accept only known numeric fields, each in a sane range; anything else is refused rather than stored or relayed.
function fields(v,spec,what){
  if(!v||typeof v!=='object'||Array.isArray(v))throw Error(`Invalid ${what}.`);
  const out={};
  for(const [k,x] of Object.entries(v)){const range=Object.hasOwn(spec,k)&&spec[k];if(!range)throw Error(`Invalid ${what}.`);
    if(x===null||x===undefined)continue;if(!num(x,...range))throw Error(`Invalid ${what}: ${k}.`);out[k]=x;}
  return out;
}
const POSITION={lat:[-90,90],lng:[-180,180],alt:[-1000,10000],accuracy:[0,100000],heading:[0,360],speed:[0,150]};
const VITALS={heartRate:[20,260],pace:[0,86400],distance:[0,2e6],elevation:[-1000,10000]};
function point(v,accuracy){
  if(!num(v.lat,-90,90)||!num(v.lng,-180,180))throw Error('Invalid position: lat and lng are required.');
  const out={lat:v.lat,lng:v.lng};
  if(accuracy){if(v.accuracy!==undefined&&v.accuracy!==null&&!num(v.accuracy,0,100000))throw Error('Invalid position: accuracy.');out.accuracy=v.accuracy??null;}
  return out;
}
function readNote(v){
  if(v===undefined||v===null)return null;
  if(typeof v!=='string')throw Error('The note must be text.');
  const t=v.trim();if(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(t))throw Error('The note must be plain text on one line.');
  if([...t].length>MAX_NOTE)throw Error(`Keep the note to ${MAX_NOTE} characters.`);
  return t||null;
}
const incident=()=>randomBytes(16).toString('hex');
function readIncident(v){if(typeof v!=='string'||!/^[0-9a-f]{32}$/.test(v))throw Error('Send the id of the SOS or regroup point.');return v;}
function readSeq(v){if(v===undefined||v===null)return null;if(!Number.isSafeInteger(v)||v<1)throw Error('Invalid seq.');return v;}
// When the phone got an SOS fix: at most 10 min old; up to 30 s ahead (clock skew) counts as now.
function readFixAt(v,now){
  if(v===undefined||v===null)return null;
  const at=typeof v==='number'?v:typeof v==='string'&&ISO.test(v)?Date.parse(v):NaN;
  if(!Number.isFinite(at))throw Error('Send fixAt as an ISO time with a time zone, or epoch milliseconds.');
  if(at>now+30000||now-at>10*60000)throw Error('fixAt must be within the last 10 minutes.');
  return Math.min(at,now);
}
export function readPosition(v,now=Date.now()){
  if(!v||typeof v!=='object'||Array.isArray(v))throw Error('Invalid position.');
  const {vitals,recorder=null,fixAt,...rest}=v;
  const position=fields(rest,POSITION,'position');
  if(position.lat===undefined||position.lng===undefined)throw Error('Invalid position: lat and lng are required.');
  if(recorder!==null&&!RECORDER.includes(recorder))throw Error('Invalid position: recorder.');
  return {position,vitals:vitals===undefined||vitals===null?null:fields(vitals,VITALS,'vitals'),recorder,fixAt:readFixAt(fixAt,now)};
}

// The group's streams: the same limits, heartbeat, recheck and slow-reader cut-off as route editing. A group has no
// "presence" list of its own: membership and positions travel in the group's events.
// Every event names the server start it comes from, so a client can drop anything from an older one.
class Streams extends Live{
  constructor(o,stamp){super(o);this.stamp=stamp;}
  presence(){}
  frame(event,data){return super.frame(event,data&&typeof data==='object'&&!Array.isArray(data)?{...data,...this.stamp}:data);}
}

export class LiveGroups {
  /** `isMember(login)`: is this login (still) allowed on the server. `name`/`color` describe a person. */
  constructor(db,{isMember,name=l=>l,color=()=>null,now=Date.now,grace=GRACE,heartbeat=25000,sweep=30000,budget}={}){
    this.db=db;this.isMember=l=>{try{return !!isMember(l);}catch(e){console.error(e);return false;}};
    this.name=name;this.color=color;this.now=now;this.grace=grace;this.groups=new Map();
    db.exec('CREATE TABLE IF NOT EXISTS live_groups (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
    // This server start: a random bootId, and an epoch counter kept in the database that rises at every start.
    db.exec('CREATE TABLE IF NOT EXISTS live_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)');
    db.prepare("INSERT INTO live_meta (key,value) VALUES ('epoch',1) ON CONFLICT(key) DO UPDATE SET value=value+1").run();
    this.epoch=Number(db.prepare("SELECT value FROM live_meta WHERE key='epoch'").get().value);this.bootId=randomBytes(16).toString('hex');
    for(const row of db.prepare('SELECT id,body FROM live_groups').all()){
      try{this.groups.set(row.id,this.#revive(JSON.parse(row.body)));}catch(e){console.error('Skipping unreadable live group',row.id,e.message);}
    }
    this.streams=new Streams({heartbeat,budget},{bootId:this.bootId,epoch:this.epoch});
    this.timer=setInterval(()=>this.sweep(),sweep);this.timer.unref?.();
    this.sweep();
  }
  close(){clearInterval(this.timer);clearInterval(this.streams.timer);for(const id of [...this.streams.rooms.keys()])this.streams.end(id,'closed');}

  // ---- storage: never positions or vitals ----
  #revive(b){
    const members=new Map((b.members||[]).map(m=>[m.login,newMember(m.login,m.joinedAt,!!m.sharesVitals)]));
    const sweep={login:typeof b.sweep?.login==='string'&&members.has(b.sweep.login)?b.sweep.login:null,threshold:num(b.sweep?.threshold,50,5000)?b.sweep.threshold:SWEEP_DEFAULT};
    return {id:b.id,name:b.name||'',lead:b.lead,control:b.control==='anyone'?'anyone':'lead',createdAt:b.createdAt,endedAt:b.endedAt||null,
      members,invites:new Map((b.invites||[]).map(i=>[i.login,i])),tokens:b.tokens||[],blocked:new Set(b.blocked||[]),
      turnaround:num(b.turnaround?.at,0,Infinity)?{at:b.turnaround.at,by:b.turnaround.by,setAt:b.turnaround.setAt}:null,sweep,
      activeAt:this.now(),...this.#signalState(),
      hike:{state:b.hike?.state||'idle',seq:b.hike?.seq||0,startedAt:b.hike?.startedAt??null,pausedAt:b.hike?.pausedAt??null,pausedMs:b.hike?.pausedMs||0,events:b.hike?.events||[]}};
  }
  // `hike`: the next hike state, saved before it replaces the one in memory (a failed save changes nothing).
  #save(g,hike=g.hike){
    const body={id:g.id,name:g.name,lead:g.lead,control:g.control,createdAt:g.createdAt,endedAt:g.endedAt,
      members:[...g.members.values()].map(m=>({login:m.login,joinedAt:m.joinedAt,sharesVitals:m.sharesVitals})),
      invites:[...g.invites.values()],tokens:g.tokens,blocked:[...g.blocked],turnaround:g.turnaround,sweep:g.sweep,hike};
    this.db.prepare('INSERT INTO live_groups (id,body) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(g.id,JSON.stringify(body));
  }
  // Memory only, never saved: regroup point, SOS alerts, the signal counter, and per login (kept when someone leaves and
  // rejoins, cleared when the group ends) the rate-limit slots and recent command ids.
  #signalState(){return {regroup:null,sos:new Map(),signalSeq:0,recent:new Map(),slots:new Map()};}
  #slots(g,login){let s=g.slots.get(login);if(!s)g.slots.set(login,s=Object.create(null));return s;}
  #purge(id){this.groups.delete(id);this.db.prepare('DELETE FROM live_groups WHERE id=?').run(id);}

  // ---- lookups ----
  #server(login){if(!this.isMember(login))throw fail(403,'This account is not a member of this server.');}
  activeGroupOf(login){for(const g of this.groups.values())if(!g.endedAt&&g.members.has(login))return g;return null;}
  // A group you are in. Not in it (or no such group): 404, so a group you are not in is never described.
  #mine(login,id,{ended=false}={}){
    this.#server(login);const g=this.groups.get(id);
    if(!g||!g.members.has(login))throw fail(404,'No such group hike.');
    if(g.endedAt&&!ended)throw fail(410,'This group hike has ended.');
    if(!g.endedAt)g.activeAt=this.now();
    return g;
  }
  #lead(login,id){const g=this.#mine(login,id);if(g.lead!==login)throw fail(403,'Only the lead can do that.');return g;}
  #free(login,except){const other=this.activeGroupOf(login);if(other&&other!==except)throw fail(409,'Leave your current group hike first.');}

  snapshot(g){
    const now=this.now(),ended=!!g.endedAt;
    const regroup=!ended&&g.regroup&&now<g.regroup.expires?{...g.regroup,byName:this.name(g.regroup.by)}:null;
    return {id:g.id,name:g.name,lead:g.lead,leadName:this.name(g.lead),control:g.control,createdAt:g.createdAt,endedAt:g.endedAt,bootId:this.bootId,epoch:this.epoch,serverTime:now,
      staleAfter:STALE,signalSeq:g.signalSeq,turnaround:g.turnaround?{...g.turnaround,byName:this.name(g.turnaround.by)}:null,sweep:{...g.sweep},regroup,
      sos:ended?[]:[...g.sos.values()].map(s=>({id:s.id,seq:s.seq,login:s.login,name:this.name(s.login),lat:s.lat,lng:s.lng,accuracy:s.accuracy,fixAt:s.fixAt,at:s.at,
        ackedBy:[...s.acks].map(l=>({login:l,name:this.name(l)}))})),
      hike:{state:ended?'ended':g.hike.state,seq:g.hike.seq,startedAt:g.hike.startedAt,pausedAt:g.hike.pausedAt,pausedMs:g.hike.pausedMs,events:g.hike.events.map(({commandId:_,...e})=>e)},
      members:[...g.members.values()].sort((a,b)=>a.joinedAt-b.joinedAt).map(m=>({login:m.login,name:this.name(m.login),color:this.color(m.login),lead:m.login===g.lead,
        joinedAt:m.joinedAt,sharesVitals:m.sharesVitals,lastSeen:m.lastSeen,stale:!!m.lastSeen&&now-m.lastSeen>STALE,
        position:ended?null:m.position,vitals:ended||!m.sharesVitals?null:m.vitals,vitalsAt:ended||!m.sharesVitals||!m.vitals?null:m.vitalsAt,
        fixAt:ended?null:m.fixAt,recorder:ended?null:m.recorder,recorderAt:ended?null:m.recorderAt})),
      invites:[...g.invites.values()].map(i=>({login:i.login,name:this.name(i.login),at:i.at}))};
  }
  #changed(g){this.#save(g);this.streams.broadcast(g.id,'group',this.snapshot(g));}

  // ---- endpoints ----
  create(login,value){
    this.#server(login);this.#free(login);
    const name=typeof value?.name==='string'?value.name.trim().slice(0,MAX_NAME):'',control=value?.control??'lead';
    if(!['lead','anyone'].includes(control))throw Error('Control must be "lead" or "anyone".');
    if(this.groups.size>=MAX_GROUPS){for(const g of [...this.groups.values()].filter(g=>g.endedAt).sort((a,b)=>a.endedAt-b.endedAt)){if(this.groups.size<MAX_GROUPS)break;this.#purge(g.id);}
      if(this.groups.size>=MAX_GROUPS)throw fail(429,'Too many group hikes on this server.');}
    const now=this.now(),id=randomBytes(12).toString('hex');
    const g={id,name,lead:login,control,createdAt:now,endedAt:null,members:new Map(),invites:new Map(),tokens:[],blocked:new Set(),
      turnaround:null,sweep:{login:null,threshold:SWEEP_DEFAULT},activeAt:now,...this.#signalState(),hike:{state:'idle',seq:0,startedAt:null,pausedAt:null,pausedMs:0,events:[]}};
    g.members.set(login,newMember(login,now));
    this.groups.set(id,g);this.#save(g);return this.snapshot(g);
  }
  mine(login){
    this.#server(login);const g=this.activeGroupOf(login);
    const invites=[...this.groups.values()].filter(x=>!x.endedAt&&x.invites.has(login)).map(x=>({id:x.id,name:x.name,lead:x.lead,leadName:this.name(x.lead),at:x.invites.get(login).at,members:x.members.size}));
    return {group:g?this.snapshot(g):null,invites};
  }
  get(login,id){return this.snapshot(this.#mine(login,id,{ended:true}));}
  invite(login,id,target){
    const g=this.#lead(login,id),who=typeof target==='string'?target.trim().toLowerCase():'';
    if(!who||!this.isMember(who))throw Error('Invite someone who is a member of this server.');
    if(g.members.has(who))return this.snapshot(g);
    // Inviting someone the lead removed lifts their block (a removed person has no invitation left), but only once the invitation is made.
    if(!g.invites.has(who)){if(g.invites.size>=MAX_INVITES)throw fail(409,'Too many open invitations.');g.blocked.delete(who);g.invites.set(who,{login:who,at:this.now()});this.#changed(g);}
    return this.snapshot(g);
  }
  uninvite(login,id,target){const g=this.#lead(login,id),who=String(target||'').toLowerCase();if(g.invites.delete(who))this.#changed(g);return this.snapshot(g);}
  #add(g,login){
    if(g.members.has(login))return;
    if(g.blocked.has(login))throw fail(403,'The lead removed you from this group hike; ask them to invite you again.');
    this.#free(login,g);
    if(g.members.size>=MAX_MEMBERS)throw fail(409,`This group hike is full (${MAX_MEMBERS} people).`);
    g.members.set(login,newMember(login,this.now()));g.activeAt=this.now();
    g.invites.delete(login);this.#changed(g);
  }
  accept(login,id){
    this.#server(login);const g=this.groups.get(id);
    if(g&&!g.endedAt&&g.members.has(login))return this.snapshot(g);
    if(!g||g.endedAt||!g.invites.has(login))throw fail(404,'This invitation is no longer open.');
    this.#add(g,login);return this.snapshot(g);
  }
  decline(login,id){this.#server(login);const g=this.groups.get(id);if(g&&!g.endedAt&&g.invites.delete(login))this.#changed(g);return {ok:true};}
  createToken(login,id){
    const g=this.#lead(login,id),now=this.now();g.tokens=g.tokens.filter(t=>t.expires>now);
    if(g.tokens.length>=MAX_TOKENS)throw fail(429,'Too many join codes are open; revoke one or wait for one to expire.');
    const token=randomBytes(32).toString('hex'),t={id:randomBytes(8).toString('hex'),hash:hash(token),expires:now+TOKEN_TTL};
    g.tokens.push(t);this.#save(g);return {id:t.id,token,expires:t.expires,url:'/#group-join='+token};
  }
  revokeToken(login,id,tokenId){const g=this.#lead(login,id),n=g.tokens.length;g.tokens=g.tokens.filter(t=>t.id!==tokenId);if(g.tokens.length!==n)this.#save(g);return {ok:true};}
  joinByToken(login,token){
    this.#server(login);
    const refused=()=>fail(404,'This join code is invalid, expired or revoked.');
    if(typeof token!=='string'||!/^[0-9a-f]{64}$/.test(token))throw refused();
    const h=hash(token),now=this.now();
    for(const g of this.groups.values()){if(g.endedAt||!g.tokens.some(t=>t.hash===h&&t.expires>now))continue;this.#add(g,login);return this.snapshot(g);}
    throw refused();
  }
  setControl(login,id,control){
    const g=this.#lead(login,id);if(!['lead','anyone'].includes(control))throw Error('Control must be "lead" or "anyone".');
    if(g.control!==control){g.control=control;this.#changed(g);}return this.snapshot(g);
  }
  // Every answer carries the server's time and start, so a client can work out its clock offset and order answers.
  #stamp(r){return {...r,serverTime:this.now(),epoch:this.epoch,bootId:this.bootId};}
  command(login,id,value,limitKey=login){return this.#stamp(this.#command(login,id,value,limitKey));}
  #command(login,id,value,limitKey){
    const g=this.#mine(login,id),type=value?.type,commandId=value?.commandId;
    if(!value||typeof value!=='object'||Array.isArray(value)||typeof type!=='string'||!(Object.hasOwn(NEXT,type)||Object.hasOwn(SIGNALS,type)))
      throw Error('Command must be start, pause, resume, regroup, regroup-clear, sos, sos-clear, sos-ack, turnaround or sweep.');
    if(commandId!==undefined&&(typeof commandId!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(commandId)))throw Error('Invalid command id.');
    const allowed=['type','commandId',...(SIGNALS[type]?.keys||[])];
    if(Object.keys(value).some(k=>!allowed.includes(k)))throw Error('Unknown field in this command.');
    // A retried request (same id, same type) changes nothing and is not sent again; the same id for another type is a
    // client error, never mistaken for a retry.
    if(commandId){
      const r=g.recent.get(login)?.find(x=>x.commandId===commandId),h=!r&&g.hike.events.findLast(e=>e.commandId===commandId&&e.by===login);
      const was=r?.type??(h?h.type:null);
      if(was&&was!==type)throw Error('That command id was already used for a different command.');
      if(r)return r.answer();
      if(h)return {seq:g.hike.seq,type,state:g.hike.state,duplicate:true};
    }
    if(SIGNALS[type])return this.#signal(g,login,type,commandId,value,limitKey);
    if(g.control==='lead'&&g.lead!==login)throw fail(403,'Only the lead can start, pause or resume this hike.');
    const out=e=>({seq:e.seq,type:e.type,at:e.at,by:e.by,byName:this.name(e.by),state:e.state});
    // A second tap by someone else (pause while already paused) changes nothing and is not sent again: everyone already
    // has that command. The answer is the hike as it is now.
    const duplicate={seq:g.hike.seq,type,state:g.hike.state,duplicate:true};
    const [from,to]=NEXT[type];
    if(g.hike.state!==from){
      if(g.hike.state===to||(type==='start'&&g.hike.state!=='idle'))return duplicate;
      throw fail(409,g.hike.state==='idle'?'The hike has not started.':'The hike is not paused.');
    }
    const slots=this.#slots(g,limitKey),now=this.now();
    if(now-(slots.command??-Infinity)<COMMAND_GAP)throw fail(429,'Too soon: wait a moment before the next start, pause or resume.');
    // The next hike state is built on a copy and saved first: a failed save leaves seq and state as they were.
    const e={seq:g.hike.seq+1,type,at:now,by:login,state:to,...(commandId?{commandId}:{})};
    const next={...g.hike,seq:e.seq,state:to,events:[...g.hike.events,e].slice(-MAX_EVENTS).map(x=>({...x}))};
    if(type==='start')next.startedAt=now;
    if(type==='pause')next.pausedAt=now;
    if(type==='resume'){next.pausedMs+=now-(g.hike.pausedAt??now);next.pausedAt=null;}
    // Only the latest command ids are remembered for retries.
    let keep=MAX_COMMAND_IDS;for(let i=next.events.length-1;i>=0;i--)if(next.events[i].commandId&&--keep<0)delete next.events[i].commandId;
    this.#save(g,next);g.hike=next;slots.command=now;g.activeAt=now;
    this.streams.broadcast(g.id,'command',out(e));
    return {...out(e),duplicate:false};
  }
  // Regroup, SOS, turnaround and sweep. Everything is checked before anything changes; a no-op is answered, not sent.
  #signal(g,login,type,commandId,v,limitKey){
    const slots=this.#slots(g,limitKey),now=this.now(),isLead=g.lead===login,spec=SIGNALS[type];
    const settings=type==='turnaround'||type==='sweep';
    if(settings&&!isLead)throw fail(403,'Only the lead can change that.');
    if(type==='sos-clear'&&!isLead&&v.login!==login)throw fail(403,'Only the sender or the lead can clear an SOS.');
    if(type==='sos-ack'&&v.login===login)throw fail(403,'Your own SOS is acknowledged by the others.');
    if(type.startsWith('regroup')&&g.control==='lead'&&!isLead)throw fail(403,'Only the lead can set a regroup point.');
    // Validate, then work out the change (null: nothing changes).
    let apply=null,ref=null;// ref: the incident this command raises or names, for the receipt
    const sosRef=(who,id,extra)=>({id,active:()=>g.sos.get(who)?.id===id,extra}),rgRef=id=>({id,active:()=>g.regroup?.id===id&&this.now()<g.regroup.expires});
    // Clears and acks name the incident id (seq starts again after a restart; an id never repeats).
    if(type==='regroup'){const p=point(v),note=readNote(v.note),expires=now+REGROUP_TTL,id=incident();ref=rgRef(id);apply=seq=>{g.regroup={id,seq,...p,note,at:now,by:login,expires};return {id,...p,note,expires};};}
    else if(type==='regroup-clear'){const want=readIncident(v.id),r=g.regroup;readSeq(v.seq);ref=rgRef(want);
      if(r&&now<r.expires&&want===r.id)apply=()=>{g.regroup=null;return {id:r.id,cleared:r.seq};};}
    else if(type==='sos'){const p={...point(v,true),fixAt:readFixAt(v.fixAt,now)},id=incident();ref=sosRef(login,id,{lat:p.lat,lng:p.lng,fixAt:p.fixAt});apply=seq=>{g.sos.delete(login);g.sos.set(login,{id,seq,login,...p,at:now,acks:new Set()});return {id,login,...p};};}
    else if(type==='sos-clear'){if(typeof v.login!=='string')throw Error('Say whose SOS to clear.');const who=v.login,want=readIncident(v.id),cur=g.sos.get(who);readSeq(v.seq);ref=sosRef(who,want);
      if(cur&&want===cur.id)apply=()=>{g.sos.delete(who);return {login:who,id:cur.id,cleared:cur.seq};};}
    else if(type==='sos-ack'){if(typeof v.login!=='string')throw Error('Say whose SOS you acknowledge.');const who=v.login,want=readIncident(v.id),cur=g.sos.get(who);readSeq(v.seq);ref=sosRef(who,want);
      if(cur&&cur.id===want&&!cur.acks.has(login)&&cur.acks.size<MAX_ACKS)apply=()=>{cur.acks.add(login);return {login:who,id:cur.id,sos:cur.seq,ackedBy:login,ackedByName:this.name(login)};};}
    else if(type==='turnaround'){
      let at=null;
      if(v.at!==null){if(typeof v.at!=='string'||!ISO.test(v.at)||!Number.isFinite(at=Date.parse(v.at)))throw Error('Send the turnaround time as an ISO time with a time zone, or null.');
        if(at<=now||at-now>TURNAROUND_MAX)throw Error('The turnaround time must be in the next 24 hours.');}
      if((g.turnaround?.at??null)!==at)apply=()=>{g.turnaround=at===null?null:{at,by:login,setAt:now};};
    }else{
      if(v.login===undefined&&v.threshold===undefined)throw Error('Send a sweep login or threshold.');
      const next={...g.sweep};
      if(v.login!==undefined){if(v.login!==null&&(typeof v.login!=='string'||!g.members.has(v.login)))throw Error('The sweep must be someone in the group, or null for auto.');next.login=v.login;}
      if(v.threshold!==undefined){if(!num(v.threshold,50,5000))throw Error('The separation threshold must be 50 to 5000 metres.');next.threshold=v.threshold;}
      if(next.login!==g.sweep.login||next.threshold!==g.sweep.threshold)apply=()=>{g.sweep=next;};
    }
    // A receipt names its incident and says whether it is still active now (a retry after a clear: active false).
    const receipt=r=>settings?r:{...r,id:ref.id,active:ref.active(),...ref.extra,signalSeq:g.signalSeq};
    if(!apply){
      // A no-op is remembered too: a late retry of this id must stay a no-op, never act on something newer.
      const seq=g.signalSeq,answer=settings?()=>({type,duplicate:true,group:this.snapshot(g)}):()=>receipt({seq,type,duplicate:true});
      if(commandId)this.#remember(g,login,commandId,type,answer);
      return answer();
    }
    if(spec.slot&&now-(slots[spec.slot]??-Infinity)<(type==='sos'?SOS_GAP:COMMAND_GAP))
      throw fail(429,type==='sos'?'An SOS was just sent: wait 10 seconds before sending another.':'Too soon: wait a moment and try again.');
    let answer;
    if(settings){
      // Saved before anyone is told; a failed save puts the settings back.
      const before={turnaround:g.turnaround,sweep:g.sweep};apply();
      try{this.#save(g);}catch(e){Object.assign(g,before);throw e;}
      const group=this.snapshot(g);this.streams.broadcast(g.id,'group',group);answer={type,duplicate:false,group};
      if(commandId)this.#remember(g,login,commandId,type,()=>({type,duplicate:true,group:this.snapshot(g)}));
    }else{
      const seq=g.signalSeq+1,s={seq,type,priority:type==='sos'||type==='sos-ack'?'sos':'normal',at:now,by:login,byName:this.name(login),...apply(seq)};
      g.signalSeq=seq;this.streams.broadcast(g.id,'signal',s);answer=receipt({...s,duplicate:false});
      if(commandId)this.#remember(g,login,commandId,type,()=>receipt({seq,type,duplicate:true}));
    }
    if(spec.slot)slots[spec.slot]=now;g.activeAt=now;
    return answer;
  }
  #remember(g,by,commandId,type,answer){const l=g.recent.get(by)||[];l.push({commandId,type,answer});if(l.length>MAX_IDS_PER_MEMBER)l.shift();g.recent.set(by,l);}
  // Someone leaving or removed takes their SOS with them, and stops being the sweep.
  #forget(g,login){g.sos.delete(login);if(g.sweep.login===login)g.sweep={...g.sweep,login:null};}
  position(login,id,value,limitKey=login){
    const g=this.#mine(login,id),m=g.members.get(login),now=this.now(),{position,vitals,recorder,fixAt}=readPosition(value,now),slots=this.#slots(g,limitKey);
    if(now-(slots.position??-Infinity)<THROTTLE)throw fail(429,'Too soon: send a position at most every 5 seconds.');
    slots.position=now;m.lastSeen=now;m.stale=false;m.position=position;m.fixAt=fixAt;g.activeAt=now;
    m.recorder=recorder;m.recorderAt=recorder?now:null;
    // Vitals travel only with the position they came with: a later position without them never repeats old ones.
    const kept=!!(vitals&&m.sharesVitals);if(kept){m.vitals=vitals;m.vitalsAt=now;}
    this.streams.broadcast(g.id,'position',{login,position,vitals:kept?vitals:null,fixAt,recorder,lastSeen:now,serverTime:now});
    return this.#stamp({ok:true,vitals:kept});
  }
  setVitals(login,id,share){
    const g=this.#mine(login,id),m=g.members.get(login);if(typeof share!=='boolean')throw Error('Send share as true or false.');
    if(m.sharesVitals!==share){m.sharesVitals=share;if(!share){m.vitals=null;m.vitalsAt=null;}this.#changed(g);}
    return this.snapshot(g);
  }
  #closeLogin(g,login,reason){for(const c of [...(this.streams.rooms.get(g.id)||[])])if(c.login===login)this.streams.close(c,reason);}
  leave(login,id){
    const g=this.#mine(login,id);g.members.delete(login);this.#forget(g,login);this.#closeLogin(g,login,'left');
    if(!g.members.size){this.#finish(g,login);return {ok:true};}
    if(g.lead===login)this.#handOff(g);
    this.#changed(g);return {ok:true};
  }
  // A new lead starts clean: the old lead's join codes and invitations end with the hand-over.
  #handOff(g,to=[...g.members.values()].sort((a,b)=>a.joinedAt-b.joinedAt)[0].login){g.lead=to;g.tokens=[];g.invites.clear();}
  /** The lead removes someone: their streams close at once and they cannot rejoin (by code) until invited again. */
  remove(login,id,target){
    const g=this.#lead(login,id),who=String(target||'').toLowerCase();
    if(who===login)throw Error('To step away, hand the lead on or leave.');
    if(!g.members.has(who))throw fail(404,'That person is not in this group hike.');
    g.members.delete(who);this.#forget(g,who);g.invites.delete(who);g.blocked.add(who);
    this.#closeLogin(g,who,'access');this.#changed(g);return this.snapshot(g);
  }
  end(login,id){this.#finish(this.#lead(login,id),login);return {ok:true};}
  #finish(g,by,reason='ended'){
    // Told while the group is still live (the streams' check refuses an ended group), then every stream closes.
    const at=this.now();this.streams.broadcast(g.id,'ended',{at,by,reason});
    g.endedAt=at;g.tokens=[];g.invites.clear();
    for(const m of g.members.values()){m.position=null;m.vitals=null;m.vitalsAt=null;m.fixAt=null;m.recorder=null;m.recorderAt=null;}
    Object.assign(g,this.#signalState());
    this.#save(g);this.streams.end(g.id,'ended');
  }
  transfer(login,id,target){
    const g=this.#lead(login,id),who=typeof target==='string'?target.trim().toLowerCase():'';
    if(!g.members.has(who)||!this.isMember(who))throw Error('Hand the lead to someone in the group.');
    if(who!==login){this.#handOff(g,who);this.#changed(g);}return this.snapshot(g);
  }
  /** Open the group's event stream. Each event (and each heartbeat) rechecks that this login is still in the group. */
  stream(login,id,req,res,client){
    const g=this.#mine(login,id);
    const check=()=>{const now=this.groups.get(id);return !!now&&!now.endedAt&&now.members.has(login)&&this.isMember(login);};
    return this.streams.join(id,req,res,{login,name:this.name(login),color:this.color(login),client,check,hello:this.snapshot(g)});
  }
  /** At startup: people no longer on the server leave their groups (a lead hands over, an empty group ends). */
  prune(){
    for(const g of [...this.groups.values()]){if(g.endedAt)continue;let changed=false;
      for(const login of [...g.invites.keys()])if(!this.isMember(login)){g.invites.delete(login);changed=true;}
      for(const login of [...g.members.keys()])if(!this.isMember(login)){g.members.delete(login);this.#forget(g,login);changed=true;}
      if(!changed)continue;
      if(!g.members.size){this.#finish(g,null);continue;}
      if(!g.members.has(g.lead))this.#handOff(g);
      this.#changed(g);}
  }
  /** On a timer: ended groups go after their grace period; an open live stream counts as activity; a group ends after
   *  5 h without activity while idle, 24 h once the hike has started, and 48 h after creation in any case; regroup
   *  points expire, expired join codes are dropped, quiet members turn stale. */
  sweep(){
    const now=this.now();
    for(const g of [...this.groups.values()]){
      if(g.endedAt){if(now-g.endedAt>=this.grace)this.#purge(g.id);continue;}
      if(now-g.createdAt>=MAX_LIFE){this.#finish(g,null,'expired');continue;}
      if([...(this.streams.rooms.get(g.id)||[])].some(c=>!c.res.destroyed&&!c.res.writableEnded))g.activeAt=now;
      if(now-g.activeAt>=(g.hike.state==='idle'?INACTIVE_IDLE:INACTIVE_HIKING)){this.#finish(g,null,'inactive');continue;}
      if(g.regroup&&now>=g.regroup.expires)g.regroup=null;
      const n=g.tokens.length;g.tokens=g.tokens.filter(t=>t.expires>now);if(g.tokens.length!==n)this.#save(g);
      for(const m of g.members.values())if(m.lastSeen&&!m.stale&&now-m.lastSeen>STALE){m.stale=true;this.streams.broadcast(g.id,'stale',{login:m.login,lastSeen:m.lastSeen});}
    }
  }
}
