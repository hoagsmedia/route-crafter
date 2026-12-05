// Live group hikes in the web app (slice B, and the web half of the QR join in slice D): the group pane opened from
// the Record card, the live stream, group start/pause/resume driving this device's recording, everyone's pucks on the
// 2D and 3D maps, and joining by invitation or QR code. The server contract is at the top of lib/live-group.mjs.
// The guide and safety tools (regroup, turnaround, sweep, SOS, the alerts at the top) are in live-group-guide.js.
// Names and everything else from the server are written with textContent, never as HTML.
import {say} from './device.js';
import {ask} from '/ask.js';
import {serverDown} from '/offline-forecast.js';
import {formatDistance,formatElevation,elevationValue,units} from '/units.js';
import {qrSVG} from '/qr.js';
import {availability} from './control-state.js';
import {groupCapacity,classify,catchUp,clockOffset,toLocal,positionGate,vitalsFrom,initials,memberRecorder,separationOf,vitalsFresh,hikeElapsed,joinToken,joinPauseAt,clusterPoints,spiderOffsets,reachability,fixAge,recorderReport,positionOrder,sendableFixAt,replaySteps,pendingLeave,putLeave,dropLeave,SOS_ENABLED} from '/live-group-core.js';
import {installGuide,GUIDE_ICON} from '/live-group-guide.js';
import {distance} from '/geo.js';

// A join link carries its token in the fragment: read it and take it out of the address bar before anything else runs.
const TOKEN=/#group-join=([0-9a-f]{64})\b/;
function takeToken(){const m=location.hash.match(TOKEN);if(!m)return null;history.replaceState(null,'',location.pathname+location.search);return m[1];}
let pendingToken=takeToken();

const $=id=>document.getElementById(id);
const el=(tag,props={},...children)=>{const n=Object.assign(document.createElement(tag),props);n.append(...children.filter(c=>c!=null&&c!==false));return n;};
const svg=(path,size=22)=>`<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
const ICON={
  play:'<path d="M8 5v14l11-7z" fill="currentColor"/>',pause:'<path d="M9 5v14M15 5v14" stroke-width="3"/>',
  invite:'<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M19 8v6M16 11h6"/>',
  qr:'<rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1"/><rect x="14" y="3.5" width="6.5" height="6.5" rx="1"/><rect x="3.5" y="14" width="6.5" height="6.5" rx="1"/><path d="M14 14h3v3M20.5 14v.01M14 20.5h.01M17 20.5h3.5V17"/>',
  eye:'<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff:'<path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7a9.6 9.6 0 0 0 4.3-1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  leave:'<path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M9 8l-4 4 4 4M5 12h11"/>',
  crown:'<path d="M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5z"/>',people:'<circle cx="9" cy="8" r="3.2"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><circle cx="16.5" cy="9" r="2.6"/><path d="M15.5 14.2A4.6 4.6 0 0 1 21 18.5"/>',
  heart:'<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/>',pace:'<circle cx="12" cy="13" r="7"/><path d="M12 13V9.5M10 3h4"/>',
  dist:'<path d="M4 19c4 0 3-6 8-6s4-7 8-7"/><circle cx="4" cy="19" r="1.5"/><circle cx="20" cy="6" r="1.5"/>',elev:'<path d="M2 19l6-9 4 5 3-4 7 8z"/>',
  camera:'<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',signal:'<path d="M5 18v-2M9 18v-5M13 18V9M17 18V5" /><path d="M3 3l18 18"/>',
  radio:'<rect x="5" y="8" width="14" height="12" rx="2"/><path d="M8 8l8-5M9 14h.01M15 14h2"/>',
};
const safeColor=c=>/^#[0-9a-f]{6}$/i.test(c||'')?c:'#6b7280';
const embedded=/RouteCrafterApp\//.test(navigator.userAgent)&&!!window.webkit?.messageHandlers?.routecrafter;
const native=message=>{try{window.webkit.messageHandlers.routecrafter.postMessage(message);}catch{}};
// A member's own recorder as reported, never guessed from the group's state: 'unconfirmed' until they report it.
const LATEST_WORD={latest:'latest reported position',previous:'previous position, from before the SOS',shared:'last shared position (which is newer is not known)'};
const LATEST_TAG={latest:'latest',previous:'previous',shared:'last shared'};
const STATUS_WORD={recording:'recording',paused:'paused',idle:'not recording',stale:'STALE: no contact for over 2 minutes',unconfirmed:'recording unconfirmed'};
const NEXT={idle:['start','Start the hike for everyone',ICON.play],running:['pause','Pause everyone',ICON.pause],paused:['resume','Resume everyone',ICON.play]};
const SEQ_KEY='route-crafter-group-seq';
const clock=ms=>{const t=Math.max(0,Math.floor(ms/1000)),h=Math.floor(t/3600),m=Math.floor(t/60)%60,s=String(t%60).padStart(2,'0');return h?`${h}:${String(m).padStart(2,'0')}:${s}`:`${m}:${s}`;};
const ago=ms=>ms<60000?`${Math.max(1,Math.round(ms/1000))} s ago`:ms<3600000?`${Math.round(ms/60000)} min ago`:`${Math.round(ms/3600000)} h ago`;
const short=m=>Math.abs(m)<1000?formatElevation(Math.abs(m)):formatDistance(Math.abs(m));
const pace=s=>{const t=Math.round(s*(units()==='metric'?1:1.609344));return {text:`${Math.floor(t/60)}:${String(t%60).padStart(2,'0')}`,min:`${Math.floor(t/60)}′`,unit:units()==='metric'?'/km':'/mi'};};
const compactElevation=m=>{const v=elevationValue(m);return v>=1000?`${(v/1000).toFixed(1)}k`:String(Math.round(v));};

export function installLiveGroup({map,tools,api,toast,recorder,getLogin,ready}){
  const me=()=>getLogin?.()||'';
  const client=(crypto.randomUUID?.()||String(Math.random()).slice(2)+Date.now()).replace(/[^a-zA-Z0-9]/g,'').slice(0,24);
  let G=null,applied=0,offset=0,es=null,retryTimer=null,retryN=0,streamUp=false,downSince=0,invites=[],tick=null;
  const responding=new Map(),inviteWrites=new Set();let pendingCommand=null,mineRequest=0;
  let nativePhase=null,nativeStats=null,asking=false,openCard=null,bannerTimer=null;
  let relay=null,radio=null;// slices F and G fill these in (see the footer)
  let lastFix=null;// this device's latest position {lat,lng,accuracy,at}: for an SOS or a regroup point at my position
  const gate=positionGate(),serverNow=()=>Date.now()+offset;
  const mine=()=>G?.members.find(m=>m.login===me())||null,isLead=()=>!!G&&G.lead===me();
  const canCommand=()=>!!G&&(G.control==='anyone'||isLead());
  const myState=()=>embedded?(nativePhase==='running'?'running':nativePhase==='paused'?'paused':'idle'):recorder.state();
  const guide=installGuide({map,tools,toast,api,ask,el,svg,embedded,native,iconButton,call,refetch,ago,short,distance,
    group:()=>G,me,isLead,canCommand,serverNow,offset:()=>offset,myFix:()=>lastFix,route:()=>recorder.route?.()?.points||null,
    renderSoon,adopt:snap=>adopt(snap),streamDown:()=>offline()});
  // at: the fix's own time (null when the browser did not say).
  window.addEventListener('myposition',e=>{if(e.detail)lastFix={lat:e.detail.lat,lng:e.detail.lng,accuracy:e.detail.accuracy,at:Number.isFinite(e.detail.at)?e.detail.at:null};});

  // ---- applied commands survive a reload, so a reopened page neither repeats nor misses one ----
  const storedSeq=id=>{try{const v=JSON.parse(localStorage.getItem(SEQ_KEY));return v?.id===id&&Number.isInteger(v.seq)?v.seq:null;}catch{return null;}};
  const storeSeq=()=>{try{if(G)localStorage.setItem(SEQ_KEY,JSON.stringify({id:G.id,seq:applied}));else localStorage.removeItem(SEQ_KEY);}catch{}};

  // ---- the group's snapshot (hello, group, or a refetch) ----
  function adopt(snap,{hello=false}={}){
    if(!snap?.id||leaving()?.id===snap.id)return;// left here; the server has not confirmed it yet
    const prev=G?.id===snap.id?G:null,fresh=!prev;
    // A snapshot from an older server start (a slow refetch across a restart) never replaces the newer boot's state.
    if(prev&&Number.isInteger(snap.epoch)&&Number.isInteger(prev.epoch)&&snap.epoch<prev.epoch)return;
    // Signals (regroup, SOS) have their own seq: a hello is the new baseline; an older snapshot keeps the newer ones.
    if(!snap.endedAt&&snap.hike?.state!=='ended')guide.adopt(prev,snap,hello);
    G=snap;
    const full=!!groupCapacity(G).memberReason;
    if(!isLead()||full){qr=null;clearInterval(qrTimer);if(sub==='qr')sub=null;paneEl?.querySelector('.gh-qr-sheet')?.remove();}
    if(!isLead()){if(sub==='invite')sub=null;menu=null;paneEl?.querySelectorAll('.gh-invites,.gh-menu').forEach(panel=>panel.remove());}
    offset=clockOffset(snap.serverTime,Date.now());
    if(snap.endedAt||snap.hike?.state==='ended')return finish('ended');
    // Inside the app, native shares positions (with its own fixes) and vitals for this group.
    if(embedded)native({type:'groupJoined',groupId:snap.id,shareVitals:!!mine()?.sharesVitals,members:snap.members?.length||0});
    if(fresh){const s=storedSeq(snap.id);
      if(s===null){applied=snap.hike.seq;storeSeq();firstSync();}else applied=s;}
    const missed=catchUp(applied,snap.hike),steps=replaySteps(missed);
    steps.forEach((st,i)=>{const last=i===steps.length-1;
      if(st.command)run(st.command,{banner:last&&serverNow()-st.command.at<10*60000});
      else runInterval(st.interval,{banner:last&&serverNow()-st.interval.to<10*60000});});
    // The app ignores a seq it already applied, so the latest command goes again with every snapshot: a phone that was
    // asleep or relaunched catches up this way.
    if(embedded&&!missed.length){const last=snap.hike.events?.find(e=>e.seq===snap.hike.seq);if(last)drive(last);}
    renderSoon();
  }
  // Joining (or opening this page for the first time) mid-hike: follow the group's state now.
  // A pause that began before this device joined starts now on it: what was walked before joining stays walked.
  function firstSync(){const h=G.hike,last=h.events?.find(e=>e.seq===h.seq),now=Date.now();
    if(embedded){if(last)drive(last,joinPauseAt(toLocal(last.at,offset),now));return;}
    if(h.state==='paused'&&recorder.state()==='running')recorder.pause(joinPauseAt(toLocal(h.pausedAt,offset),now));
    else if(h.state==='running'||h.state==='paused')queuePrompt('start',()=>askStart(last?.byName||G.leadName));
  }
  // One command, in seq order: a duplicate is dropped; a gap refetches the group first.
  function onCommand(cmd,{fromSnapshot=false,banner=true}={}){
    const c=classify(applied,cmd);if(c==='drop')return;
    if(c==='gap'){refetch();return;}
    if(!fromSnapshot){const h=G.hike;
      G.hike={...h,seq:cmd.seq,state:cmd.state,...(cmd.type==='start'?{startedAt:cmd.at,pausedAt:null}:cmd.type==='pause'?{pausedAt:cmd.at}:{pausedAt:null,pausedMs:(h.pausedMs||0)+(h.pausedAt?cmd.at-h.pausedAt:0)}),events:[...(h.events||[]),cmd].slice(-500)};}
    run(cmd,{banner});renderSoon();
  }
  // Inside the app the native side shows the banner (with a haptic) itself.
  function run(cmd,{banner=true}={}){applied=cmd.seq;storeSeq();drive(cmd);if(banner&&!embedded)showBanner(cmd);}
  // A pause and resume both missed (a gap, a reload, a late join of the stream) are one completed past interval: the app
  // gets it as one message, and the web recorder adds it to its pauses as it was (never ending it "now").
  function runInterval(iv,{banner=true}={}){applied=iv.seq;storeSeq();
    const from=toLocal(iv.from,offset),to=toLocal(iv.to,offset);
    if(embedded)native({type:'groupInterval',groupId:G.id,from:new Date(from).toISOString(),to:new Date(to).toISOString(),seq:iv.seq});
    else recorder.interval?.(from,to);
    if(banner&&!embedded)showBanner(iv.resume);}
  // Inside the iPhone app the native recorder records: it gets the command (and asks before a start). In a browser the
  // web recorder follows it at the server's time.
  function drive(cmd,localAt){
    const at=localAt??toLocal(cmd.at,offset);// the server's time on this device's clock
    if(embedded){native({type:'groupCommand',seq:cmd.seq,command:cmd.type,at:new Date(at).toISOString(),byName:cmd.byName||'',groupId:G.id});return;}
    if(cmd.type==='pause')recorder.pause(at);
    else if(cmd.type==='resume')recorder.resume(at);
    else if(cmd.type==='start')queuePrompt('start',()=>askStart(cmd.byName));
  }
  // Group prompts wait their turn: never over another dialog (such as Save this hike?) nor while a recording is being
  // finished or waits to be saved.
  const queued=new Map();let queueTimer=null;
  const free=()=>!asking&&!document.querySelector('dialog[open]')&&(embedded||recorder.state()!=='busy');
  function queuePrompt(key,fn){queued.set(key,fn);drain();}
  function drain(){clearTimeout(queueTimer);queueTimer=null;if(!queued.size)return;
    if(!free()){queueTimer=setTimeout(drain,1000);return;}
    const [key,fn]=queued.entries().next().value;queued.delete(key);
    Promise.resolve().then(fn).catch(()=>{}).finally(()=>{if(queued.size)queueTimer=setTimeout(drain,300);});}
  // A group start never starts this device's recording without the hiker saying yes.
  async function askStart(byName){
    if(embedded||asking||!G||recorder.state()!=='idle'||G.hike.state==='idle')return;asking=true;const id=G.id;
    try{const yes=await ask({title:'Start recording?',message:`${byName||'The lead'} started the group hike. Record your own track too?`,confirm:'Start recording',cancel:'Not now'});
      if(!yes||G?.id!==id||recorder.state()!=='idle')return;
      if(!recorder.start())toast('Finish or upload the hike waiting in Record first.');
    }finally{asking=false;}
  }
  // A recording that starts while in a group (after that prompt, or by hand) follows the group at once: if the group is
  // paused, so is the new recording, from now.
  window.addEventListener('recordingchange',e=>{if(embedded||!e.detail?.active||!G)return;
    setTimeout(()=>{if(G?.hike.state==='paused'&&recorder.state()==='running')recorder.pause(Date.now());},0);});
  async function refetch(){if(!G)return;const id=G.id;
    try{const snap=await api('live-groups/'+id);if(G?.id===id)adopt(snap);}
    catch(e){if(G?.id===id&&[403,404,410].includes(e.status))finish(e.status===410?'ended':'access');}}

  // ---- the live stream: reconnects with backoff, never while the server is known to be down ----
  function connect(){
    if(!G||es||typeof EventSource!=='function')return;clearTimeout(retryTimer);retryTimer=null;
    if(serverDown()){markDown();return;}// 'server-recovered' or 'online' tries again
    const s=es=new EventSource(`/api/live-groups/${G.id}/live?client=${client}`);
    lastEvent=Date.now();
    const on=(type,fn)=>s.addEventListener(type,e=>{if(es!==s)return;lastEvent=Date.now();let d;try{d=JSON.parse(e.data);}catch{return;}fn(d);});
    on('hello',snap=>{retryN=0;streamUp=true;downSince=0;adopt(snap,{hello:true});guide.check();});
    on('group',adopt);
    on('command',cmd=>onCommand(cmd));
    on('signal',s=>guide.onSignal(s));
    on('position',p=>{const m=G?.members.find(x=>x.login===p.login);if(!m)return;
      if(Number.isFinite(p.serverTime))offset=clockOffset(p.serverTime,Date.now());
      m.position=p.position;m.lastSeen=p.lastSeen;m.stale=false;m.fixAt=p.fixAt??null;m.recorder=p.recorder??null;m.recorderAt=p.recorder?p.lastSeen:null;if(p.vitals){m.vitals=p.vitals;m.vitalsAt=p.serverTime;}renderSoon();});
    on('stale',x=>{const m=G?.members.find(y=>y.login===x.login);if(m){m.stale=true;m.lastSeen=x.lastSeen;renderSoon();}});
    on('ended',x=>{const by=x.by===me()?'you':G?.members.find(m=>m.login===x.by)?.name;finish('ended',by);});
    on('gone',({reason})=>{if(es!==s)return;s.close();es=null;streamUp=false;
      if(reason==='ended'||reason==='left')return finish(reason);
      retry();});// 'access' (are we still in it?) and 'closed' (a restart): refetch, then reconnect
    s.onerror=()=>{if(es!==s)return;s.close();es=null;markDown();retry();};
  }
  function markDown(){if(streamUp||!downSince)downSince=Date.now();streamUp=false;renderSoon();}
  // The stream counts as down after 15 s (a quick reconnect is not an alert); the 5 s tick then raises it.
  function disconnect(){es?.close();es=null;streamUp=false;clearTimeout(retryTimer);retryTimer=null;}
  // 2 s, 4 s … 60 s, with jitter, so a restart does not bring every phone back at the same instant.
  function retry(){if(!G||retryTimer)return;const id=G.id,wait=Math.min(60000,2000*2**retryN++)*(.6+Math.random()*.4);
    retryTimer=setTimeout(async()=>{retryTimer=null;if(G?.id!==id)return;
      if(serverDown())return markDown();
      try{adopt(await api('live-groups/'+id));if(G?.id===id)connect();}
      catch(e){if(G?.id!==id)return;if([403,404,410].includes(e.status))finish(e.status===410?'ended':'access');else retry();}},wait);}
  // A stream can go quiet without failing (a proxy holding a dead connection open), and its heartbeats are invisible
  // here: after a minute of silence the group is fetched once; if the stream missed anything, it is opened again.
  let lastEvent=0,probing=false;
  async function watchdog(){
    if(!G||!es||probing||Date.now()-lastEvent<60000||serverDown())return;probing=true;const id=G.id,seen=new Map(G.members.map(m=>[m.login,m.lastSeen||0]));
    try{const snap=await api('live-groups/'+id);if(G?.id!==id)return;lastEvent=Date.now();
      const missed=snap.hike.seq>applied||snap.members.some(m=>(m.lastSeen||0)>(seen.get(m.login)||0));adopt(snap);
      if(missed&&G?.id===id){disconnect();connect();}}
    catch(e){if(G?.id===id&&[403,404,410].includes(e.status))finish(e.status===410?'ended':'access');}
    finally{probing=false;}
  }
  const reconnectNow=()=>{renderSoon();if(!G){refreshMine();return;}if(!es){clearTimeout(retryTimer);retryTimer=null;retryN=0;retry();}};
  window.addEventListener('server-unreachable',renderSoon);window.addEventListener('offline',renderSoon);
  window.addEventListener('server-recovered',reconnectNow);window.addEventListener('online',reconnectNow);

  // ---- end of this device's part in the group: nothing of it (stream, timers, pucks, camera) is left behind ----
  // A pause the group started does not outlive the group here: it is resumed, or (`finishing`: the recording is being
  // finished) left for Finish to close at the end of the track. Inside the app, groupLeft tells native to do the same.
  function finish(reason,by,{finishing=false}={}){
    if(!G)return;const id=G.id;disconnect();G=null;applied=0;storeSeq();openCard=null;spread=null;menu=null;sub=null;stopCamera();clearInterval(qrTimer);qr=null;
    queued.delete('start');if(embedded)native({type:'groupLeft',groupId:id,finishing});
    clearInterval(tick);tick=null;clearPucks();gate.reset();reported={state:null,at:0};guide.clear();
    const resumed=!embedded&&!finishing&&recorder.state()==='paused'&&recorder.resume(Date.now());
    const after=resumed?' Your recording resumed: the group’s pause ended with it.':' Your own recording keeps going.';
    if(reason==='ended')toast(`The group hike has ended${by?` (ended by ${by})`:''}.${after}`);
    else if(reason==='access')toast(`You are no longer in this group hike.${after}`);
    else if(resumed)toast(after.trim());
    renderSoon();
  }
  // A leave is kept (group and origin) until the server confirms it: posting stops at once, the group's snapshots are
  // ignored meanwhile, and it is sent again (backing off to a minute) after a reload, on reconnecting, or when online.
  let leaveTimer=null,leaveN=0;
  // It belongs to the login that left: sent only while that login is signed in here, and with X-RC-Account, so the server
  // refuses it (409) if the Tailscale account has changed in between. Another account never sends or removes it.
  // One slot per (origin, login); none for an empty or unknown login (then the leave is tried once, not kept).
  const leaving=()=>pendingLeave(localStorage,location.origin,me());
  function queueLeave(id){leaveN=0;if(putLeave(localStorage,location.origin,me(),id))return sendLeave();
    if(identityKnown())api(`live-groups/${id}/leave`,'POST',undefined,{headers:{'X-RC-Account':me()}}).catch(()=>{});}
  function forgetLeave(id){dropLeave(localStorage,location.origin,me(),id);renderSoon();}
  async function sendLeave(){clearTimeout(leaveTimer);leaveTimer=null;if(!identityKnown())return;const p=leaving();if(!p)return;
    const again=()=>{leaveTimer=setTimeout(sendLeave,Math.min(60000,3000*2**leaveN++));};
    if(serverDown())return again();
    try{await api(`live-groups/${p.id}/leave`,'POST',undefined,{headers:p.login?{'X-RC-Account':p.login}:{}});forgetLeave(p.id);}
    catch(e){if([403,404,410].includes(e.status))forgetLeave(p.id);else again();}}
  // Joining that same group again takes the pending leave back.
  // (An answer to an older "my group" request, sent before this join or creation, must not end the new group.)
  function joined(snap){mineRequest++;forgetLeave(snap.id);adopt(snap);start();}
  window.addEventListener('online',()=>{leaveN=0;sendLeave();});window.addEventListener('server-recovered',()=>{leaveN=0;sendLeave();});
  // The signed-in account: until it is known (or when looking it up failed) no group is fetched and no leave is sent.

  // (The login stays empty until a lookup succeeds, so a failed one blocks both; a later success unblocks them.)
  const identityKnown=()=>!!me();
  async function refreshMine(){
    if(serverDown()||!identityKnown())return;
    const request=++mineRequest;try{const r=await api('live-groups/mine');if(request!==mineRequest)return;invites=Array.isArray(r.invites)?r.invites:[];
      if(r.group&&r.group.id!==G?.id){adopt(r.group);start();}else if(!r.group&&G)finish('access');
      if(invites.some(i=>!prompted.has(i.id)))queuePrompt('invite',promptInvites);renderSoon();}catch{}
  }
  function start(){if(!G)return;connect();clearInterval(tick);tick=setInterval(()=>{if(G){renderSoon();watchdog();guide.check();reportState();}},5000);}
  // A new invitation asks once (per page); it also stays in the group pane to accept later.
  const prompted=new Set();
  async function promptInvites(){
    if(G||asking)return;const inv=invites.find(i=>!prompted.has(i.id));if(!inv)return;prompted.add(inv.id);
    asking=true;let yes;try{yes=await ask({title:`Join ${inv.leadName}’s group hike?`,message:`${inv.name?`“${inv.name}” · `:''}${inv.members} ${inv.members===1?'person':'people'}. Everyone in the group sees where you are while you are in it.`,confirm:'Join',cancel:'Later'});}finally{asking=false;}
    if(yes&&invites.some(i=>i.id===inv.id))accept(inv.id);
  }
  async function accept(id){if(responding.has(id))return;responding.set(id,'Joining…');renderSoon();try{forgetLeave(id);const snap=await api(`live-groups/${id}/accept`,'POST');invites=invites.filter(i=>i.id!==id);joined(snap);openPane();toast(`You joined ${snap.leadName}’s group hike.`);}catch(e){toast(e.message);refreshMine();}finally{responding.delete(id);renderSoon();}}
  async function decline(id){
    if(responding.has(id))return;responding.set(id,'Declining…');renderSoon();
    try{await api(`live-groups/${id}/decline`,'POST');mineRequest++;invites=invites.filter(i=>i.id!==id);}
    catch(e){toast(e.message);}finally{responding.delete(id);renderSoon();}
  }
  async function join(token){
    try{await sendLeave();const snap=await api('live-groups/join','POST',{token});joined(snap);openPane();toast(`You joined ${snap.leadName}’s group hike.`);}
    catch(e){toast(e.status===409?`${e.message} (open the group pane to leave it).`:e.message);}
  }
  // A join link opened from outside (a message, the camera app) asks before joining.
  function joinFromLink(token){queuePrompt('join',async()=>{asking=true;let yes;
    try{yes=await ask({title:'Join this group hike?',message:'Join this group hike? Everyone in it sees where you are.',confirm:'Join',cancel:'Not now'});}finally{asking=false;}
    if(yes)await join(token);});}
  window.addEventListener('hashchange',()=>{const t=takeToken();if(t)Promise.resolve(ready).catch(()=>{}).then(()=>joinFromLink(t));});
  // The app's recording went from idle to running: it gets the latest command again (never timed before now), so a
  // recording started while the group is paused pauses at once.
  window.addEventListener('group-resync',()=>{if(!embedded||!G)return;const h=G.hike,last=h.events?.find(e=>e.seq===h.seq);
    if(last)drive(last,joinPauseAt(toLocal(last.at,offset),Date.now()));});
  // The iPhone app's native Record screen opens the pane, and its own QR scanner hands back the token it read.
  window.addEventListener('open-group',()=>openPane());
  window.addEventListener('group-join',e=>{const t=joinToken(e.detail?.token,location.origin);if(t)join(t);else toast('That is not a group hike code from this server.');});

  // ---- positions and vitals: at most one every 5 s while recording; one refused or sent offline is dropped ----
  const num=(x,lo,hi)=>Number.isFinite(x)&&x>=lo&&x<=hi;
  async function postPosition(c){
    if(embedded||!G||!num(c?.lat,-90,90)||!num(c?.lng,-180,180))return;
    const now=Date.now();if(!gate.ready(now)||serverDown())return;gate.sent(now);
    const body={lat:c.lat,lng:c.lng,recorder:recorderReport(myState())};
    const fixAt=sendableFixAt(c.fixAt,Date.now());if(fixAt!==null)body.fixAt=Math.min(serverNow(),Math.round(fixAt+offset));
    for(const [k,lo,hi] of [['alt',-1000,10000],['accuracy',0,100000],['heading',0,360],['speed',0,150]])if(num(c[k],lo,hi))body[k]=c[k];
    if(mine()?.sharesVitals){const v=vitalsFrom(embedded?nativeStats||{}:recorder.stats()||{});if(Object.keys(v).length)body.vitals=v;}
    const id=G.id;
    try{await api(`live-groups/${id}/position`,'POST',body);reported={state:body.recorder,at:Date.now()};}
    catch(e){if(G?.id===id&&[403,404,410].includes(e.status))refetch();}// 429 or no signal: this fix is simply not shared
  }
  // A recorder that pauses or stops sends no fixes: its new state goes with the last fix at once, and while paused
  // every minute (so it is not taken for lost), as long as that fix is under 9.5 minutes old (the server's limit).
  let reported={state:null,at:0};
  function reportState(){if(embedded||!G||!lastFix||G.hike.state==="idle")return;const state=recorderReport(myState()),now=Date.now();
    if(state==="idle"&&reported.state===null)return;// never shared a position yet: not recording is not a reason to start
    if(sendableFixAt(lastFix.at,now)===null)return;// a fix too old (or of unknown time) to report as current
    if(state!==reported.state||(state==='paused'&&now-reported.at>=60000))postPosition({...lastFix,fixAt:lastFix.at});}
  window.addEventListener('recordingchange',()=>setTimeout(reportState,0));
  recorder.fix=p=>{const c=p.coords;lastFix={lat:c.latitude,lng:c.longitude,accuracy:c.accuracy,at:Number.isFinite(p.timestamp)?p.timestamp:Date.now()};if(embedded||!G||G.hike.state==='idle')return;postPosition({fixAt:lastFix.at,lat:c.latitude,lng:c.longitude,alt:c.altitude,accuracy:c.accuracy,heading:c.heading,speed:c.speed});};
  // Finish while in a group: asked once whether to leave it too (yes by default). A lead's leaving hands the lead to the
  // earliest-joined member (the server does that). The group's pause is left for Finish to close with the track.
  async function leaveNow(finishing){if(!G)return;const id=G.id;finish('left',null,{finishing});queueLeave(id);}
  // Inside the app the native recorder finishes, and native asks this itself.
  recorder.finishing=async()=>{if(!G||embedded)return;const next=G.members.filter(m=>m.login!==me()).sort((a,c)=>a.joinedAt-c.joinedAt)[0];
    const yes=await ask({title:'Leave the group too?',message:isLead()?(next?`You stop sharing your position, and ${next.name} leads the group from now.`:'You are the only one in it, so the group hike ends.'):'You stop sharing your position with the group.',confirm:'Leave group',cancel:'Stay in group'});
    if(yes)await leaveNow(true);};
  // Optional: the iPhone app's native Finish may also hand the answer to the page (it can leave by itself instead).
  window.addEventListener('group-finish',e=>{if(e.detail?.leave)leaveNow(true);});
  // The iPhone app tells the page about its recording: phase, distance (m), elevation (altitude, m), pace (s/km) and
  // heartRate, for the pane. The app shares positions and vitals itself (groupJoined tells it the group and opt-in).
  window.addEventListener('native-recording',e=>{const d=e.detail||{};nativePhase=['running','paused','idle'].includes(d.phase)?d.phase:null;
    nativeStats={distance:d.distance,elevation:d.elevation,pace:d.pace,heartRate:d.heartRate};
    renderSoon();});

  // ---- pause banner ----
  const banner=el('div',{className:'gh-banner',hidden:true});banner.setAttribute('role','status');guide.stack.insertBefore(banner,guide.stack.children[2]);
  function showBanner(cmd){if(!G)return;const who=cmd.by===me()?'you':`${cmd.byName||'someone'}${cmd.by===G.lead?' (lead)':''}`;
    banner.innerHTML=svg(cmd.type==='pause'?ICON.pause:ICON.play,18);banner.append(el('span',{textContent:`${{start:'Started',pause:'Paused',resume:'Resumed'}[cmd.type]||'Changed'} by ${who}`}));
    banner.dataset.kind=cmd.type;banner.hidden=false;clearTimeout(bannerTimer);bannerTimer=setTimeout(()=>{banner.hidden=true;},8000);}

  // ---- map pucks (2D and 3D): initials in the person's colour, heading arrow, crown, dashed when paused, faded with a
  // STALE tag after 2 minutes, a ring on the sweep, pulsing red with an SOS. Pucks within 25 px share a count bubble (an
  // SOS never hides in one); a tap on the bubble spreads them out. A tap on a puck opens its short card (name, status,
  // age); a second tap, or a tap on the card, shows everything. 3D markers sit on the ground (MapLibre places a marker's
  // centre at the terrain's height there) and are moved, not rebuilt, while they look the same. ----
  let layer=null,spread=null;const pucks=new Map(),bubbles=new Map();
  // Mine from this device's recorder; others' as they reported it (the server does not carry it yet: 'unconfirmed').
  const statusOf=m=>m.login===me()?({paused:'paused',running:'recording'}[myState()]||'idle'):memberRecorder(m,serverNow(),G.staleAfter||120000);
  // openCard {id, full}: id is the map item's (a login, or login~sos for the SOS marker).
  const isOpen=id=>openCard?.id===id;
  function fillPuck(node,m,{sos,offset,id,latest}){
    const status=statusOf(m),open=isOpen(id),sweep=guide.sweepOf(G)===m.login;
    node.className='gh-puck'+(m.lead?' lead':'')+(status==='paused'?' paused':'')+(status==='stale'?' stale':'')+(sweep?' sweep':'')+(sos?' sos':'')+(latest?' latest':'')+(open?' open':'');
    node.style.setProperty('--person',safeColor(m.color));node.setAttribute('role','button');node.tabIndex=0;node.style.translate=offset?`${offset.dx}px ${offset.dy}px`:'';
    const label=`${m.name}${m.lead?' (lead)':''}${sweep?' (sweep)':''}${sos?`: SOS here, ${guide.sosFix(guide.sosOf(m.login))}`:''}${latest?`: ${LATEST_WORD[latest]} (the SOS is at the red marker)`:''}: ${STATUS_WORD[status]}${m.lastSeen?`, last contact ${ago(serverNow()-m.lastSeen)}`:''}`;
    node.setAttribute('aria-label',label);node.title=label;node.setAttribute('aria-expanded',String(open));
    const parts=[];const h=m.position?.heading;
    if(Number.isFinite(h)&&!sos){const a=el('span',{className:'gh-heading'});a.style.transform=`rotate(${Math.round(h)}deg)`;parts.push(a);}
    parts.push(el('span',{className:'gh-ini',textContent:initials(m.name)}));
    if(m.lead){const c=el('span',{className:'gh-crown'});c.innerHTML=svg(ICON.crown,11);parts.push(c);}
    if(latest)parts.push(el('span',{className:'gh-tag latest',textContent:LATEST_TAG[latest]}));
    else if(sos){const o=guide.sosOf(m.login),age=Number.isFinite(o?.fixAt)?Math.round((serverNow()-o.fixAt)/60000):null;
      parts.push(el('span',{className:'gh-tag sos',textContent:age>=1?`SOS · ${age} min`:'SOS',title:guide.sosFix(o)}));}else if(status==='stale')parts.push(el('span',{className:'gh-tag stale',textContent:'STALE'}));
    if(open)parts.push(card(m,openCard.full,id));
    node.replaceChildren(...parts);
    node.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();tapPuck(id);}};
    return node;
  }
  // The short card: name, status and age. The full one adds where they are and the vitals they share.
  function card(m,full,id){
    const now=serverNow(),status=statusOf(m),lead=G.members.find(x=>x.lead),route=recorder.route?.()?.points,sos=guide.sosOf(m.login);
    const c=el('div',{className:'gh-card'+(full?' full':'')});c.setAttribute('role','group');c.setAttribute('aria-label',`${m.name} details`);
    c.addEventListener('click',e=>{e.stopPropagation();if(!full&&isOpen(id)){openCard={id,full:true};paintPucks();}});
    const word=(status==='stale'?'STALE: no contact':STATUS_WORD[status][0].toUpperCase()+STATUS_WORD[status].slice(1))+(m.recorderAt&&status!=='stale'?` (reported ${ago(now-m.recorderAt)})`:'');
    c.append(el('div',{className:'gh-card-head'},avatar(m,null),el('b',{textContent:m.name}),el('small',{textContent:m.lastSeen?`contact ${ago(now-m.lastSeen)}`:'never seen'})),
      el('p',{className:'gh-card-status'+(sos?' sos':'')},sos?`SOS · sent ${ago(now-sos.at)} · ${guide.sosFix(sos)} · `:'',word));
    if(!full){c.append(el('p',{className:'gh-card-more',textContent:say('Tap for details')}));return c;}
    // Server contact (when the server last heard from them) is not the location's age: positions carry no fix time, so
    // the location says only how accurate it was.
    const acc=m.position?.accuracy;
    c.append(el('p',{className:'gh-card-status',textContent:m.position?`Location ${Number.isFinite(acc)?`±${short(acc)}`:'accuracy unknown'} · ${fixAge(m.fixAt,now)}`:'No location yet'}));
    if(sos)c.append(el('p',{className:'gh-card-status sos',textContent:guide.seenBy(sos)}),guide.ackButton(sos));
    if(m.lead)c.append(el('p',{className:'gh-card-status',textContent:'Lead: separation is measured from here'}));
    else if(lead){const b=separationOf(route,m,lead);
      c.append(el('p',{className:'gh-card-status',textContent:!b.known?`Behind the lead: unknown (${b.why})`:Math.abs(b.metres)<=b.accuracy?`With the lead (±${short(b.accuracy)})`:`${short(b.metres)} ${b.metres>0?'behind':'ahead of'} the lead (±${short(b.accuracy)}, ${b.along?'along the route':'straight line'})`}));}
    const v=vitalsFresh(m,now)?m.vitals:null,tiles=[];
    if(v){if(Number.isFinite(v.heartRate))tiles.push(tile(ICON.heart,String(v.heartRate),'bpm','Heart rate','heart'));
      if(Number.isFinite(v.pace)){const p=pace(v.pace);tiles.push(tile(ICON.pace,p.text,p.unit,'Pace'));}
      if(Number.isFinite(v.distance)){const [n,u]=formatDistance(v.distance).split(' ');tiles.push(tile(ICON.dist,n,u,'Distance'));}
      if(Number.isFinite(v.elevation)){tiles.push(tile(ICON.elev,compactElevation(v.elevation),units()==='metric'?'m':'ft','Elevation'));}}
    c.append(tiles.length?el('div',{className:'gh-tiles'},...tiles):el('p',{className:'gh-card-note',textContent:m.sharesVitals?'No recent vitals':'Position only'}));
    return c;
  }
  function tile(icon,value,unit,label,kind=''){const t=el('div',{className:'gh-tile '+kind,title:label});t.setAttribute('aria-label',`${label}: ${value} ${unit}`);
    const i=el('span',{className:'gh-tile-icon'});i.innerHTML=svg(icon,15);t.append(i,el('b',{textContent:value}),el('small',{textContent:unit}));return t;}
  // First tap: the short card; second: everything; third: closed.
  function tapPuck(id){openCard=!isOpen(id)?{id,full:false}:openCard.full?null:{id,full:true};paintPucks();}
  function spreadOut(ids){spread=new Set(ids);openCard=null;paintPucks();}
  // A tap anywhere but a puck closes its card, and anywhere but a spread-out group gathers it back into its bubble.
  document.addEventListener('pointerdown',e=>{if(!openCard&&!spread)return;const onPuck=!!e.target.closest?.('.gh-puck'),onBubble=!!e.target.closest?.('.gh-cluster');
    setTimeout(()=>{let changed=false;if(openCard&&!onPuck){openCard=null;changed=true;}if(spread&&!onPuck&&!onBubble){spread=null;changed=true;}if(changed)paintPucks();},0);},true);
  map.on('zoomstart',()=>{spread=null;});map.on('zoomend',()=>{if(G)renderSoon();});
  // 3D: clusters depend on the view, so they are worked out again when the camera stops.
  const scenes=new WeakSet();
  window.addEventListener('terrain-scene',e=>{const scene=e.detail;if(!scene||scenes.has(scene))return;scenes.add(scene);
    scene.on('zoomstart',()=>{spread=null;});scene.on('moveend',()=>{if(G)renderSoon();});if(G)renderSoon();});
  // Who is on the map: everyone else with a position. An SOS is anchored at its own point (where it was sent from);
  // that person's shared position, when it is somewhere else, shows too, marked by which fix is newer: "latest",
  // "previous" (older than the SOS's) or "last shared" (the order is not known).
  const placed=()=>G.members.filter(m=>m.login!==me()).flatMap(m=>{const o=guide.sosOf(m.login),p=m.position;
    if(!o)return p?[{id:m.login,m,at:{lat:p.lat,lng:p.lng},sos:false}]:[];
    const out=[{id:m.login+'~sos',m,at:{lat:o.lat,lng:o.lng},sos:true}];
    if(p&&distance([o,p])>Math.max(15,p.accuracy||0,o.accuracy||0))out.push({id:m.login,m,at:{lat:p.lat,lng:p.lng},sos:false,latest:positionOrder(m.fixAt,o.fixAt)});
    return out;});
  // Pucks and bubbles for one map: each item is {s, offset} (a puck, moved by offset px when spread out) or
  // {bubble:{members, offset}} (drawn at its first member's place, moved to the middle of the cluster).
  function arrange(shown,project){
    const pts=shown.map(s=>{const p=project(s.at);return {id:s.id,x:p.x,y:p.y,alone:s.sos||isOpen(s.id)};});
    const by=new Map(shown.map(s=>[s.id,s])),pt=new Map(pts.map(p=>[p.id,p])),out=[];
    for(const c of clusterPoints(pts,25)){
      if(c.ids.length===1){out.push({s:by.get(c.ids[0]),offset:null});continue;}
      if(spread&&c.ids.some(id=>spread.has(id))){const off=spiderOffsets(c.ids.length);
        c.ids.forEach((id,i)=>{const p=pt.get(id);out.push({s:by.get(id),offset:{dx:Math.round(c.x+off[i].dx-p.x),dy:Math.round(c.y+off[i].dy-p.y)}});});continue;}
      const seed=pt.get(c.ids[0]);out.push({bubble:{members:c.ids.map(id=>by.get(id)),offset:{dx:Math.round(c.x-seed.x),dy:Math.round(c.y-seed.y)}}});}
    return out;
  }
  function fillBubble(node,b){
    const names=b.members.map(s=>s.m.name),stale=b.members.filter(s=>statusOf(s.m)==='stale').length;
    node.className='gh-cluster'+(b.members.some(s=>s.m.lead)?' lead':'');node.setAttribute('role','button');node.tabIndex=0;node.style.translate=`${b.offset.dx}px ${b.offset.dy}px`;
    const label=say(`${names.length} people here: ${names.join(', ')}${stale?` (${stale} STALE)`:''}. Tap to spread them out.`);node.setAttribute('aria-label',label);node.title=label;
    node.style.setProperty('--person',safeColor(b.members[0].m.color));
    node.replaceChildren(el('span',{className:'gh-cluster-n',textContent:String(names.length)}));
    if(stale)node.append(el('span',{className:'gh-tag stale',textContent:'STALE'}));
    node.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();spreadOut(b.members.map(s=>s.id));}};
    return node;
  }
  const bubbleKey=b=>b.members.map(s=>s.id).join('|');
  function paintPucks(){
    if(!G)return clearPucks();
    layer??=L.layerGroup().addTo(map);const shown=placed(),keep=new Set(),keepB=new Set();
    for(const item of arrange(shown,at=>map.latLngToContainerPoint([at.lat,at.lng]))){
      if(item.bubble){const b=item.bubble,key=bubbleKey(b),seed=b.members[0].at;keepB.add(key);let x=bubbles.get(key);
        if(!x){const node=document.createElement('div');const marker=L.marker([seed.lat,seed.lng],{icon:L.divIcon({className:'gh-marker',html:node,iconSize:[44,44]}),keyboard:false,zIndexOffset:45});
          marker.on('click',()=>spreadOut(b.members.map(s=>s.id)));marker.addTo(layer);bubbles.set(key,x={marker,node});}
        else x.marker.setLatLng([seed.lat,seed.lng]);
        fillBubble(x.node,b);continue;}
      const {s,offset}=item,m=s.m,look={sos:s.sos,offset,id:s.id,latest:s.latest};keep.add(s.id);let p=pucks.get(s.id);const at=[s.at.lat,s.at.lng];
      if(!p){const node=fillPuck(document.createElement('div'),m,look);
        const marker=L.marker(at,{icon:L.divIcon({className:'gh-marker',html:node,iconSize:[40,40]}),keyboard:false,zIndexOffset:40});
        marker.on('click',()=>tapPuck(s.id));marker.addTo(layer);pucks.set(s.id,p={marker,node});}
      else{fillPuck(p.node,m,look);p.marker.setLatLng(at);}
      p.marker.setZIndexOffset(isOpen(s.id)?120:s.sos?110:offset?90:m.lead?50:40);}
    for(const [id,p] of pucks)if(!keep.has(id)){layer.removeLayer(p.marker);pucks.delete(id);}
    for(const [key,x] of bubbles)if(!keepB.has(key)){layer.removeLayer(x.marker);bubbles.delete(key);}
    if(openCard&&!keep.has(openCard.id))openCard=null;
    paint3D(shown);
  }
  // 3D: the same pucks and bubbles as screen-space markers, clustered for the 3D camera; each is rebuilt only when how
  // it looks changes (an open card's age every 5 s), and otherwise just moved.
  function paint3D(shown){
    const scene=tools?.getScene3D?.();if(!scene){tools?.setOverlay3D('group',null);return;}
    const bucket=Math.floor(serverNow()/5000),sweep=guide.sweepOf(G),markers=[];
    for(const item of arrange(shown,at=>scene.project([at.lng,at.lat]))){
      if(item.bubble){const b=item.bubble,seed=b.members[0].at;
        markers.push({lng:seed.lng,lat:seed.lat,z:7,key:JSON.stringify(['bubble',bubbleKey(b),b.offset,b.members.map(s=>statusOf(s.m))]),
          make:()=>{const node=fillBubble(document.createElement('div'),b);node.addEventListener('click',e=>{e.stopPropagation();spreadOut(b.members.map(s=>s.id));});return node;}});continue;}
      const {s,offset}=item,m=s.m,open=isOpen(s.id),look={sos:s.sos,offset,id:s.id,latest:s.latest};
      markers.push({lng:s.at.lng,lat:s.at.lat,z:open?9:s.sos?8:m.lead?7:6,
        key:JSON.stringify([s.id,m.name,m.color,m.lead,statusOf(m),Math.round(m.position?.heading??-1),s.sos,s.latest,sweep===m.login,offset,s.sos?guide.sosFix(guide.sosOf(m.login)):0,open?[openCard.full,bucket,m.vitalsAt]:0]),
        make:()=>{const node=fillPuck(document.createElement('div'),m,look);node.addEventListener('click',e=>{e.stopPropagation();tapPuck(s.id);});return node;}});}
    tools?.setOverlay3D('group',{lines:[],markers});
  }
  function clearPucks(){if(layer){layer.clearLayers();}pucks.clear();bubbles.clear();tools?.setOverlay3D('group',null);}

  // ---- the group pane (a sheet like Share) ----
  let draft={name:'',control:'lead',link:''},paneEl=null,backdrop=null,menu=null,sub=null,members=null,qr=null,qrTimer=null,camera=null,closingTimer=null;
  let creating=false,loadingMembers=false,membersError=false;
  const offline=()=>!!G&&(serverDown()||(!streamUp&&downSince&&Date.now()-downSince>15000));
  function openPane(){
    if(paneEl){render();return;}
    clearTimeout(closingTimer);document.querySelectorAll('.group-pane,.gh-backdrop').forEach(n=>n.remove());
    backdrop=el('div',{className:'share-backdrop gh-backdrop'});paneEl=el('div',{className:'share-pane group-pane',role:'dialog'});paneEl.setAttribute('aria-label','Group hike');
    backdrop.onclick=closePane;document.addEventListener('keydown',esc,true);paneEl.addEventListener('focusout',()=>setTimeout(renderSoon,0));
    document.body.append(backdrop,paneEl);render();
    requestAnimationFrame(()=>requestAnimationFrame(()=>{backdrop?.classList.add('open');paneEl?.classList.add('open');paneEl?.querySelector('button')?.focus({preventScroll:true});}));
    if(!G)refreshMine();
  }
  function esc(e){if(e.key!=='Escape')return;e.preventDefault();e.stopPropagation();if(sub){sub=null;stopCamera();render();}else closePane();}
  function closePane(){if(!paneEl)return;membersError=false;const p=paneEl,b=backdrop;paneEl=backdrop=null;sub=null;menu=null;stopCamera();clearInterval(qrTimer);document.removeEventListener('keydown',esc,true);
    p.classList.remove('open');b.classList.remove('open');closingTimer=setTimeout(()=>{p.remove();b.remove();},320);$('record-group')?.focus({preventScroll:true});}
  let frame=0;
  function renderSoon(){if(frame)return;frame=requestAnimationFrame(()=>{frame=0;render();});}
  // The pane is not redrawn under a finger holding SOS, nor while a time or a list is being picked (it is after).
  const paneBusy=()=>guide.busy()||!!(paneEl?.contains(document.activeElement)&&document.activeElement.matches('select,input[type=time]'));
  function render(){
    paintButton();paintPucks();guide.paint();if(!paneEl||paneBusy())return;
    const focused=document.activeElement?.dataset?.key;
    paneEl.replaceChildren(...(G?groupView():emptyView()));
    if(focused)paneEl.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus({preventScroll:true});
  }
  function iconButton(key,icon,label,onclick,{className='',pressed,locked=false,hint}={}){
    const b=el('button',{type:'button',className:'gh-icon '+className+(locked?' locked':''),title:label});b.dataset.key=key;b.innerHTML=svg(icon);
    b.setAttribute('aria-label',label);if(pressed!==undefined)b.setAttribute('aria-pressed',String(pressed));
    if(locked){b.setAttribute('aria-disabled','true');const c=el('span',{className:'gh-lock'});c.innerHTML=svg(ICON.crown,11);b.append(c);b.onclick=()=>toast(hint);}
    else b.onclick=onclick;return b;}
  const closeButton=()=>{const c=el('button',{type:'button',className:'icon-button share-close',textContent:'×',onclick:closePane,title:'Close'});c.dataset.key='close';c.setAttribute('aria-label','Close group hike');return c;};
  function avatar(m,status){const a=el('span',{className:'gh-avatar',textContent:initials(m.name)});a.style.setProperty('--person',safeColor(m.color));a.setAttribute('aria-hidden','true');
    if(status){const d=el('span',{className:'gh-dot '+status});a.append(d);}return a;}

  function emptyView(){
    const out=[el('div',{className:'share-grip'}),el('div',{className:'share-head'},el('h3',{textContent:'Group hike'}),closeButton())];
    if(leaving())out.push(el('p',{className:'helper',role:'status',textContent:say('Left on this device. Waiting for server confirmation.')}));
    if(sub==='scan')return out.concat(paneEl.querySelector('.gh-scanner')||scanView());
    for(const inv of invites){const yes=el('button',{type:'button',className:'primary',textContent:'Join',onclick:()=>accept(inv.id)}),no=el('button',{type:'button',className:'secondary',textContent:'Decline',onclick:()=>decline(inv.id)});
      const pending=responding.get(inv.id);
      if(pending){availability(yes,pending,'Join');availability(no,pending,'Decline');yes.className='secondary';(pending==='Declining…'?no:yes).textContent=pending;}
      yes.dataset.key='join-'+inv.id;no.dataset.key='decline-'+inv.id;
      out.push(el('div',{className:'gh-invite'},el('span',{className:'share-who'},el('b',{textContent:`${inv.leadName}’s group hike`}),el('small',{textContent:`${inv.name?`${inv.name} · `:''}${inv.members} ${inv.members===1?'person':'people'}`})),no,yes));}
    // The form survives re-renders (an invitation arriving, a poll): what was typed or chosen is kept in `draft`.
    const name=el('input',{type:'text',maxLength:80,placeholder:'Name, e.g. Mt Baldy · Guided',className:'gh-name',value:draft.name});name.setAttribute('aria-label','Group hike name');name.dataset.key='name';
    name.oninput=()=>{draft.name=name.value;};
    const seg=controlToggle(()=>draft.control,v=>{draft.control=v;},true);
    const create=el('button',{type:'button',className:'primary full',textContent:'Start a group'});create.dataset.key='create';create.disabled=creating;
    create.onclick=async()=>{if(creating)return;creating=create.disabled=true;try{const snap=await api('live-groups','POST',{name:draft.name.trim(),control:draft.control});draft={name:'',control:'lead',link:''};mineRequest++;adopt(snap);start();toast('Group created. Invite people or show them the QR code.');}catch(e){toast(e.message);}finally{creating=false;renderSoon();}};
    const scan=el('button',{type:'button',className:'secondary full gh-scan'});scan.dataset.key='scan';scan.innerHTML=svg(ICON.camera,20);scan.append(el('span',{textContent:'Scan to join'}));
    // Inside the iPhone app (no BarcodeDetector there) the app scans and sends back 'group-join' with the token.
    scan.onclick=()=>{if(embedded){native({type:'scanQR'});return;}sub='scan';render();};
    out.push(el('div',{className:'gh-create'},name,el('div',{className:'gh-row'},el('span',{className:'gh-label',textContent:'Who can pause and resume'}),seg),create),scan,
      el('p',{className:'helper',textContent:say('You lead: start, pause and resume for everyone.')}));
    return out;
  }
  // Lead only (crown) or anyone (people). Non-leads see it, but cannot change it.
  function controlToggle(get,set,editable){
    const box=el('div',{className:'gh-control',role:'radiogroup'});box.setAttribute('aria-label','Who can start, pause and resume');
    for(const [v,icon,label] of [['lead',ICON.crown,'Only the lead can start, pause and resume'],['anyone',ICON.people,'Anyone in the group can start, pause and resume']]){
      const b=el('button',{type:'button',role:'radio',title:label});b.dataset.control=v;b.dataset.key='control-'+v;b.innerHTML=svg(icon,18);b.setAttribute('aria-label',label);
      const on=get()===v;b.setAttribute('aria-checked',String(on));b.classList.toggle('selected',on);
      if(!editable){b.setAttribute('aria-disabled','true');b.onclick=()=>toast(`Only the lead (${G?.leadName}) can change who controls the hike.`);}
      else b.onclick=()=>{set(v);box.querySelectorAll('[role=radio]').forEach(x=>{const y=x===b;x.setAttribute('aria-checked',String(y));x.classList.toggle('selected',y);});};
      box.append(b);}
    return box;
  }
  function groupView(){
    const now=serverNow(),h=G.hike,lead=isLead(),you=mine();
    const status={idle:'Not started',running:'Hiking',paused:'Paused'}[h.state]||'';
    const title=el('div',{className:'gh-title'},el('h3',{textContent:G.name||`${G.leadName}’s group`}),el('small',{textContent:h.startedAt?`${status} · ${clock(hikeElapsed(h,now))}`:status}));
    const toggle=controlToggle(()=>G.control,v=>setControl(v),lead);
    const out=[el('div',{className:'share-grip'}),el('div',{className:'share-head gh-head'},title,toggle,closeButton())];
    const [next,nextLabel,nextIcon]=NEXT[h.state]||NEXT.idle;
    const reason=commandReason(),primary=iconButton('primary',nextIcon,reason||nextLabel,()=>command(next),{className:'gh-primary'});
    availability(primary,reason,nextLabel);
    const {inviteReason,memberReason}=groupCapacity(G),openInvites=G.invites?.length||0;
    const invite=iconButton('invite',ICON.invite,inviteReason&&openInvites?'Manage invitations':'Invite people on this server',()=>{sub=sub==='invite'?null:'invite';menu=null;render();},{pressed:sub==='invite'});
    availability(invite,openInvites?'':inviteReason);
    const code=iconButton('qr',ICON.qr,'Show a QR code to join',()=>{if(!isLead()||groupCapacity(G).memberReason)return;sub=sub==='qr'?null:'qr';menu=null;render();},{pressed:sub==='qr'});
    availability(code,memberReason);
    out.push(el('div',{className:'gh-controls'},primary,...(lead?[invite,code]:[]),
      iconButton('vitals',you?.sharesVitals?ICON.eye:ICON.eyeOff,you?.sharesVitals?'Sharing my pace, distance and elevation: tap to stop':'Share my pace, distance and elevation with the group',()=>setVitals(!you?.sharesVitals),{className:'gh-eye',pressed:!!you?.sharesVitals}),
      iconButton('leave',ICON.leave,lead?'End or leave the group hike':'Leave the group hike',()=>leaveOrEnd(),{className:'gh-leave'})));
    if(reason)out.push(el('p',{className:'helper',role:'status',textContent:say(reason)}));
    out.push(...guide.paneParts());
    if(lead&&menu?.kind==='leave')out.push(menuView());
    if(lead&&sub==='invite')out.push(...inviteView());
    if(lead&&!memberReason&&sub==='qr')out.push(...qrView());
    const list=el('div',{className:'gh-members'});
    for(const m of G.members)list.append(memberRow(m,now));
    out.push(list);
    out.push(footer());
    return out;
  }
  function memberRow(m,now){
    const status=statusOf(m),self=m.login===me(),v=vitalsFresh(m,now)?m.vitals:null;
    const right=el('span',{className:'gh-vitals'});
    if(status==='stale')right.append(el('small',{className:'gh-ago',textContent:`contact ${ago(now-m.lastSeen)}`}));
    else if(!m.sharesVitals)right.append(el('small',{className:'gh-position-only',textContent:'position only'}));
    else if(v){if(Number.isFinite(v.heartRate))right.append(stat(ICON.heart,String(v.heartRate),`Heart rate ${v.heartRate} bpm`,'heart'));
      if(Number.isFinite(v.pace)){const p=pace(v.pace);right.append(stat(ICON.pace,p.min,`Pace ${p.text} ${p.unit}`));}
      if(Number.isFinite(v.elevation))right.append(stat(ICON.elev,compactElevation(v.elevation),`Elevation ${formatElevation(v.elevation)}`));}
    const name=el('span',{className:'gh-who'},el('b',{textContent:self?`${m.name} (you)`:m.name}));
    if(m.lead){const c=el('span',{className:'gh-row-crown',title:'Lead'});c.innerHTML=svg(ICON.crown,14);c.setAttribute('aria-label','Lead');name.append(c);}
    if(guide.sweepOf(G)===m.login){const c=el('span',{className:'gh-row-sweep',title:'Sweep'});c.innerHTML=svg(GUIDE_ICON.sweep,14);c.setAttribute('aria-label','Sweep');name.append(c);}
    if(guide.sosOf(m.login))name.append(el('span',{className:'gh-tag sos',textContent:'SOS'}));
    else if(status==='stale')name.append(el('span',{className:'gh-tag stale',textContent:'STALE'}));
    name.append(el('small',{className:'gh-sr',textContent:STATUS_WORD[status]}));
    // Your own avatar: hold it 2 s (a ring fills) to send an SOS. A tap only says so.
    let face=avatar(m,status);
    if(SOS_ENABLED&&self&&!guide.sosOf(m.login)){const b=el('button',{type:'button',className:'gh-avatar-sos',title:say('Hold for 2 seconds to send an SOS')});b.dataset.key='self-sos';b.setAttribute('aria-label',say('Send an SOS: hold for 2 seconds'));
      b.append(face,el('span',{className:'gh-hold-ring'}));face=guide.hold(b,guide.sendSOS);}
    const row=el(isLead()&&!self?'button':'div',{className:'gh-member'+(guide.sosOf(m.login)?' sos':'')},face,name,right);
    if(isLead()&&!self){row.type='button';row.dataset.key='member-'+m.login;row.setAttribute('aria-expanded',String(menu?.login===m.login));row.title=`${m.name}: make lead or remove`;
      row.onclick=()=>{menu=menu?.login===m.login?null:{kind:'member',login:m.login};sub=null;render();};}
    if(isLead()&&menu?.kind==='member'&&menu.login===m.login){const box=el('div',{className:'gh-member-wrap'},row,menuView());return box;}
    return row;
  }
  function stat(icon,value,label,kind=''){const s=el('span',{className:'gh-stat '+kind,title:label});s.setAttribute('aria-label',label);const i=el('span');i.innerHTML=svg(icon,14);s.append(i,el('b',{textContent:value}));return s;}
  function menuView(){
    const box=el('div',{className:'gh-menu'});
    const b=(key,text,fn,danger=false)=>{const x=el('button',{type:'button',className:danger?'secondary danger':'secondary',textContent:text,onclick:fn});x.dataset.key=key;return x;};
    if(menu.kind==='member'){const m=G.members.find(x=>x.login===menu.login);if(!m){menu=null;return box;}
      box.append(b('make-lead',`Make ${m.name} lead`,()=>transfer(m)),b('remove',`Remove ${m.name}`,()=>remove(m),true));}
    else if(menu.kind==='leave'){const next=G.members.filter(m=>m.login!==me()).sort((a,c)=>a.joinedAt-c.joinedAt)[0];
      const end=b('end','End for everyone',endGroup,true);availability(end,offline()?'Reconnect to end the group for everyone.':'');box.append(end);
      if(next||offline())box.append(b('leave-only',next?`Leave · ${next.name} leads`:'Leave group on this device',leave));}
    return box;
  }
  function footer(){
    // Only with no signal: what still reaches the group. Slice F (Bluetooth relay, iPhone app) and G (radio) report
    // through window events 'group-relay' {detail:{nearby}} and 'group-radio' {detail:{status,label}}.
    // Shown only when degraded (no live link, or someone has gone quiet): how many can still be reached (fresh within
    // staleAfter) and the age of the oldest member state this device has.
    const reach=reachability(G.members,me(),serverNow(),G.staleAfter||120000),down=offline();
    const f=el('div',{className:'gh-footer'+(down?' down':''),hidden:!down&&!reach.stale.length&&!(relay?.nearby>0)&&!radio?.status});f.setAttribute('role','status');
    const s=el('span',{className:'gh-footer-signal'});s.innerHTML=svg(ICON.signal,16);
    s.append(el('span',{textContent:[down?'No signal':'Live',reach.total?`${reach.reachable}/${reach.total} in contact with the server (last 2 min)`:'',reach.oldest!=null?`oldest contact ${ago(reach.oldest)}`:'',relay?.nearby>0?`${relay.nearby} nearby via Bluetooth`:''].filter(Boolean).join(' · ')}));
    s.title='Contact is when the server last heard from each person; a location can be older than that.';
    const r=el('span',{className:'gh-footer-radio',hidden:!radio?.status});r.dataset.slot='radio';r.innerHTML=svg(ICON.radio,16);r.append(el('span',{textContent:radio?.label||'Radio'}));
    f.append(s,r);f.dataset.slot='relay';return f;
  }
  window.addEventListener('group-relay',e=>{relay=e.detail||null;renderSoon();});
  window.addEventListener('group-radio',e=>{radio=e.detail||null;renderSoon();});

  // ---- invite, QR, scan ----
  function inviteView(){
    const box=el('div',{className:'gh-sub gh-invites'});box.append(el('h4',{textContent:'Invite people on this server'}));
    if(!members){
      if(membersError){box.append(el('button',{type:'button',className:'secondary',textContent:'Retry',onclick:()=>{membersError=false;render();}}));}
      else{
        box.append(el('p',{className:'helper',textContent:'Loading…'}));
        if(!loadingMembers){loadingMembers=true;api('members').then(l=>{members=Array.isArray(l)?l:[];},e=>{membersError=true;toast(e.message);}).finally(()=>{loadingMembers=false;renderSoon();});}
      }
      return [box];
    }
    const inGroup=new Set(G.members.map(m=>m.login)),invited=new Set((G.invites||[]).map(i=>i.login)),people=members.filter(p=>!inGroup.has(p.login));
    if(!people.length)box.append(el('p',{className:'helper',textContent:'Everyone on this server is in the group, or nobody else is invited to the server yet.'}));
    for(const p of people){const who=p.name||p.login,on=invited.has(p.login);
      const go=el('button',{type:'button',className:'share-go'+(on?' done':''),title:on?`Cancel the invitation for ${who}`:`Invite ${who}`});go.dataset.key='invite-'+p.login;go.setAttribute('aria-label',go.title);
      go.innerHTML=on?svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>',20):svg('<path d="M12 5v14M5 12h14"/>',20);
      const key=G.id+'/'+p.login,reason=inviteWrites.has(key)?(on?'Cancelling invitation…':'Inviting…'):on?'':groupCapacity(G).inviteReason;
      availability(go,reason);
      go.onclick=async()=>{if(!isLead()||inviteWrites.has(key)||!on&&groupCapacity(G).inviteReason)return;
        inviteWrites.add(key);renderSoon();const id=G.id;try{const snap=on?await api(`live-groups/${G.id}/invites/${encodeURIComponent(p.login)}`,'DELETE'):await api(`live-groups/${G.id}/invites`,'POST',{login:p.login});if(G?.id!==id||!isLead())return;adopt(snap);if(!on)toast(`Invited ${who}. They see a prompt in Route Crafter.`);}catch(e){toast(e.message);}finally{inviteWrites.delete(key);renderSoon();}};
      const a=el('span',{className:'share-avatar',textContent:initials(who)});a.setAttribute('aria-hidden','true');
      box.append(el('div',{className:'share-person'},a,el('span',{className:'share-who'},el('b',{textContent:who}),el('small',{textContent:on?'Invited':p.login})),go));}
    return [box];
  }
  function qrView(){
    const box=el('div',{className:'gh-sub gh-qr-sheet'});box.append(el('h4',{textContent:'Scan to join'}));
    const valid=qr&&qr.group===G.id&&toLocal(qr.expires,offset)-Date.now()>60000;
    if(!valid){box.append(el('p',{className:'helper',textContent:'Making a code…'}));if(!qr?.loading)newCode();return [box];}
    const art=el('div',{className:'gh-qr'});art.innerHTML=qrSVG(location.origin+qr.url);art.firstChild.setAttribute('aria-label','QR code to join this group hike');
    const left=el('small',{className:'gh-qr-expiry'}),update=()=>{const ms=toLocal(qr.expires,offset)-Date.now();left.textContent=ms>0?`Server members only · expires in ${clock(ms)}`:'Expired';if(ms<=0){clearInterval(qrTimer);qr=null;renderSoon();}};
    update();clearInterval(qrTimer);qrTimer=setInterval(()=>{if(!left.isConnected)return clearInterval(qrTimer);update();},1000);
    const copy=el('button',{type:'button',className:'secondary',textContent:'Copy link'});copy.dataset.key='copy-link';
    copy.onclick=async()=>{if(!isLead()||groupCapacity(G).memberReason||!qr?.url)return;try{await navigator.clipboard.writeText(location.origin+qr.url);toast('Join link copied. It works for 15 minutes, for people on this server.');}catch{toast('Copy is not available here.');}};
    box.append(art,left,copy);return [box];
  }
  async function newCode(){
    if(!isLead()||groupCapacity(G).memberReason)return;
    const id=G.id,request=qr={loading:true,group:id};
    try{const t=await api(`live-groups/${id}/join-tokens`,'POST');if(qr===request&&isLead()&&G.id===id)qr={...t,group:id};}
    catch(e){if(qr===request){qr=null;toast(e.message);if(sub==='qr')sub=null;}}renderSoon();
  }
  function scanView(){
    const box=el('div',{className:'gh-sub gh-scanner'}),back=el('button',{type:'button',className:'secondary',textContent:'Back',onclick:()=>{sub=null;stopCamera();render();}});back.dataset.key='scan-back';
    const video=el('video',{className:'gh-video',autoplay:true,muted:true,playsInline:true});video.setAttribute('aria-label','Camera');
    const note=el('p',{className:'helper',textContent:'Point the camera at the lead’s code.'});
    const link=el('input',{type:'url',placeholder:'Or paste the join link',className:'gh-link',value:draft.link||''});link.setAttribute('aria-label','Join link');link.dataset.key='join-link';
    link.oninput=()=>{draft.link=link.value;};
    const go=el('button',{type:'button',className:'primary',textContent:'Join'});go.dataset.key='join-go';
    const submit=()=>{const t=joinToken(link.value,location.origin);if(!t)return toast('That is not a group hike link from this server.');draft.link='';sub=null;stopCamera();render();join(t);};
    go.onclick=submit;link.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();submit();}});
    box.append(video,note,el('div',{className:'gh-row'},link,go),back);
    startCamera(video,note);return [box];
  }
  // One camera stream at a time: a re-render while the camera is still being opened waits for it, and closing the
  // scanner (or the pane) before it opens stops it as soon as it arrives.
  let camGen=0,camPending=false;
  async function startCamera(video,note){
    if(camera)return attach(video);if(camPending)return;
    const can='BarcodeDetector' in window&&navigator.mediaDevices?.getUserMedia;
    if(!can){video.hidden=true;note.textContent=embedded?'Scan the code with the iPhone camera, or paste the join link here.':'Can’t scan here. Paste the join link instead.';return;}
    camPending=true;const gen=camGen;
    try{const formats=await BarcodeDetector.getSupportedFormats?.();if(formats&&!formats.includes('qr_code'))throw Error('no qr');
      if(gen!==camGen)return;
      const detector=new BarcodeDetector({formats:['qr_code']});
      const stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:'environment'},audio:false});
      if(gen!==camGen||sub!=='scan'||!paneEl||camera){stream.getTracks().forEach(t=>t.stop());return;}
      camera={stream,detector,timer:null};attach(paneEl.querySelector('.gh-video')||video);
      camera.timer=setInterval(async()=>{const v=paneEl?.querySelector('.gh-video');if(!camera||!v||v.readyState<2)return;
        try{for(const code of await detector.detect(v)){if(gen!==camGen)return;const t=joinToken(code.rawValue,location.origin);if(t){stopCamera();sub=null;render();join(t);return;}}}catch{}},300);
    }catch{if(gen===camGen){video.hidden=true;note.textContent='The camera is not available. Paste the join link instead.';}}
    finally{camPending=false;if(gen!==camGen&&sub==='scan'){const box=paneEl?.querySelector('.gh-scanner');if(box)startCamera(box.querySelector('video'),box.querySelector('.helper'));}}
  }
  function attach(video){if(camera){video.srcObject=camera.stream;video.play?.().catch(()=>{});}}
  function stopCamera(){camGen++;if(!camera)return;clearInterval(camera.timer);camera.stream.getTracks().forEach(t=>t.stop());camera=null;}

  // ---- actions ----
  async function call(path,method='POST',body){const id=G?.id;if(!id)return null;try{const r=await api(`live-groups/${id}/${path}`,method,body);return r;}catch(e){toast(e.message);if([404,410].includes(e.status))refetch();return null;}}
  function commandReason(){
    if(!canCommand())return 'Only the lead can start, pause or resume this hike.';
    if(pendingCommand?.id===G.id)return {start:'Starting…',pause:'Pausing…',resume:'Resuming…'}[pendingCommand.type];
    return offline()?'Reconnecting…':'';
  }
  async function command(type){
    if(!G||commandReason()||type!==NEXT[G.hike.state]?.[0])return;
    const request=pendingCommand={id:G.id,type};renderSoon();
    try{
      const commandId=(crypto.randomUUID?.()||String(Date.now())).replace(/[^a-zA-Z0-9]/g,'').slice(0,32),r=await call('command','POST',{type,commandId});
      if(G?.id!==request.id)return;
      if(!r||r.seq>applied+1||r.duplicate&&r.seq>applied){await refetch();return;}
      if(!r.duplicate)onCommand(r);
    }finally{if(pendingCommand===request)pendingCommand=null;renderSoon();}
  }
  async function setControl(v){if(v===G.control)return;const r=await call('control','PUT',{control:v});if(r)adopt(r);else renderSoon();}
  async function setVitals(share){const r=await call('vitals','PUT',{share});if(r){adopt(r);toast(share?'Sharing your pace, distance and elevation with the group.':'Your vitals are no longer shared. People see your position only.');}}
  async function transfer(m){if(!isLead())return;menu=null;const r=await call('lead','POST',{login:m.login});if(r){adopt(r);toast(`${m.name} leads the group now.`);}}
  async function remove(m){if(!await ask({title:`Remove ${m.name}?`,message:'They can’t rejoin unless you invite them again.',confirm:'Remove',danger:true}))return;
    if(!isLead())return;menu=null;const r=await call(`members/${encodeURIComponent(m.login)}`,'DELETE');if(r)adopt(r);}
  async function leaveOrEnd(){
    if(isLead()){menu=menu?.kind==='leave'?null:{kind:'leave'};sub=null;render();return;}
    if(await ask({title:'Leave the group hike?',message:'You stop sharing your position. Your own recording keeps going.',confirm:'Leave',cancel:'Stay'}))leave();
  }
  async function leave(){if(!G)return;const id=G.id;finish('left');queueLeave(id);}
  async function endGroup(){if(!await ask({title:'End the group hike for everyone?',message:'Everyone stops seeing each other. Each person’s own recording keeps going.',confirm:'End for everyone',danger:true}))return;
    if(isLead()&&!offline()&&await call('end'))finish('left');}

  // ---- the Record card's group button: the live member count, or a dot for an invitation ----
  function paintButton(){const b=$('record-group'),n=$('record-group-count');if(!b)return;
    const count=G?G.members.length:0,label=G?`Group hike: ${count} ${count===1?'person':'people'}`:invites.length?`Group hike: ${invites.length} invitation${invites.length>1?'s':''}`:'Group hike';
    b.setAttribute('aria-label',label);b.title=label;b.classList.toggle('active',!!G);b.classList.toggle('paused',G?.hike.state==='paused');
    n.hidden=!G&&!invites.length;n.textContent=G?String(count):'!';}
  $('record-group')?.addEventListener('click',openPane);

  // ---- start: a join link first, then the group you are in and any invitations ----
  Promise.resolve(ready).catch(()=>{}).then(async()=>{if(!identityKnown())return;await sendLeave();const t=pendingToken;pendingToken=null;if(!G)await refreshMine();if(t&&!G)joinFromLink(t);else if(t)toast('You are already in a group hike: leave it first to join another.');});
  setInterval(()=>{sendLeave();if(!G&&!document.hidden)refreshMine();},60000);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)return;if(!G)refreshMine();else if(!es)reconnectNow();});
  window.addEventListener('unitschange',renderSoon);
  paintButton();
}
