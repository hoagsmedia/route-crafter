// Live group hikes, the guide and safety tools (batch 2): the regroup point, the turnaround countdown (merged with
// sunset), the sweep and its separation alert, SOS, and the alerts at the top of the screen: an active SOS (it stays
// until cleared), short notices, and "positions unverified" while the live link is down or most of the group is quiet.
// Signals (regroup, SOS) have their own seq; see lib/live-group.mjs. Names and notes are written with textContent only.
// Inside the iPhone app the passing notices and their haptics are native: the page sends {type:'groupSignal', …}.
import {say} from './device.js';
import {classifySignal,signalOrder,SOS_ENABLED,autoSweep,separationAlerts,reachability,positionsUnverified,nextClockTime,countdownChoice,nextSunset,toLocal,clearMatches,fixAge,applyAck,seenBy,sameIncident,sendableFixAt,senderPhase} from '/live-group-core.js';

const HOLD_MS=2000,NOTICE_MS=10000,STALE=120000;
// navigator.vibrate patterns (ms on, off, on…): the SOS long and strong, the rest short.
const BUZZ={sos:[600,200,600,200,900],regroup:[200,100,200],separation:[250,120,250],unverified:[300,150,300]};
const THRESHOLDS=[100,200,300,500,750,1000,1500,2000,3000,5000];
const PLAIN=/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
export const GUIDE_ICON={
  pin:'<path d="M12 21s-6.5-5.8-6.5-11.2a6.5 6.5 0 0 1 13 0C18.5 15.2 12 21 12 21z"/><circle cx="12" cy="9.8" r="2.3"/>',
  clock:'<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.6 2.6M9 2.5h6"/>',
  sweep:'<circle cx="12" cy="7" r="3"/><path d="M6.5 20a5.5 5.5 0 0 1 11 0"/><circle cx="12" cy="13" r="10" stroke-dasharray="3 3"/>',
  sos:'<circle cx="12" cy="12" r="10"/><text x="12" y="15.2" text-anchor="middle" font-size="8.6" font-weight="800" font-family="system-ui,sans-serif" fill="currentColor" stroke="none">SOS</text>',
  sun:'<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6 6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4"/>',
  locate:'<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5" fill="currentColor"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  warn:'<path d="M12 3 2 20h20z"/><path d="M12 10v4.5M12 17.5v.01"/>',
};
const duration=ms=>{const m=Math.round(ms/60000);return ms<60000?'under a minute':m<60?`${m} min`:`${Math.floor(m/60)} h${m%60?` ${m%60} min`:''}`;};
const hhmm=ms=>new Date(ms).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'});
const inputTime=ms=>{const d=new Date(ms);return `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;};
const newId=()=>(crypto.randomUUID?.()||String(Math.random()).slice(2)+Date.now()).replace(/[^a-zA-Z0-9]/g,'').slice(0,32);

/** x: the group's live state and helpers, from live-group.js (see its call). */
export function installGuide(x){
  const {map,tools,toast,api,ask,el,svg,embedded,native,iconButton,group:G,me,isLead,canCommand,serverNow,offset,myFix,route,renderSoon,refetch,adopt,call,ago,short,distance}=x;
  let sigEpoch=null,sigSeq=0,panel=null,draft={note:'',time:''},alerted=new Set(),sepLast=new Map(),unverified=false,unverifiedBuzz=0;
  // sending: this device's own SOS on its way {group, commandId, phase:'locating'|'waiting'|'received'|'failed', tries,
  // message}. 'received' only on the server's JSON answer for that command id.
  let sending=null,handTimer=null;
  let sun=null,holding=0,retry=null,noteTimer=null,pinOpen=false,pin=null,sosSig='',chipSig='',pinSig='';
  const staleAfter=g=>g?.staleAfter||STALE;
  const nameOf=login=>G()?.members.find(m=>m.login===login)?.name||login;
  const away=p=>{const f=myFix()||G()?.members.find(m=>m.login===me())?.position;return f&&p?` · ${short(distance([f,p]))} away`:'';};

  // ---- the stack at the top of the screen: SOS rows, the unverified alert, (the pause banner,) a notice, the countdown ----
  const stack=el('div',{className:'gh-top'}),sosBox=el('div',{className:'gh-sos-box'});sosBox.setAttribute('role','alert');
  const warn=el('div',{className:'gh-unverified',hidden:true});warn.setAttribute('role','alert');
  const note=el('div',{className:'gh-banner gh-note',hidden:true}),chip=el('div',{className:'gh-chip',hidden:true});
  stack.append(sosBox,warn,note,chip);document.body.append(stack);
  // Inside the app, SOS and regroup haptics are native (posted with each signal); the web's own alerts use its haptic.
  const buzz=kind=>{if(embedded){if(kind!=='sos'&&kind!=='regroup')native({type:'haptic'});return;}try{navigator.vibrate?.(BUZZ[kind]);}catch{}};
  // Inside the app every signal goes to native, which shows the banner and haptic (a locked phone still gets them) and
  // de-duplicates by type + login/by + at (the server's raw epoch ms). Snapshots re-send active ones; that is safe.
  const tell=(g,s)=>{if(embedded&&g)native({type:'groupSignal',groupId:g.id,signal:s.type,id:s.id??null,seq:s.seq??null,at:s.at,login:s.login??null,
    name:s.login?(s.name||nameOf(s.login)):null,by:s.by??null,byName:s.byName??null,note:s.note??null,cleared:s.cleared??null,fixAt:s.fixAt??null,accuracy:s.accuracy??null,sos:s.sos??null,ackedBy:typeof s.ackedBy==='string'?s.ackedBy:null,ackedByName:s.ackedByName??null});};
  // A passing notice (10 s). In the app, SOS and regroup notices are native; separation and unverified stay here.
  function notice(kind,icon,text,alert=false){
    if(embedded&&/^(sos|regroup)/.test(kind))return;const i=el('span',{className:'gh-note-icon'});i.innerHTML=svg(icon,18);
    const close=el('button',{type:'button',className:'gh-note-close',textContent:'×',title:'Dismiss'});close.setAttribute('aria-label','Dismiss');close.onclick=()=>{note.hidden=true;};
    note.replaceChildren(i,el('span',{textContent:text}),close);note.dataset.kind=kind;note.setAttribute('role',alert?'alert':'status');note.hidden=false;
    clearTimeout(noteTimer);noteTimer=setTimeout(()=>{note.hidden=true;},NOTICE_MS);
  }

  // ---- signals: applied once, in their own seq order; a gap refetches (the snapshot's regroup and sos are the truth) ----
  function onSignal(s){
    const g=G();if(!g)return;const c=classifySignal({epoch:sigEpoch,seq:sigSeq},s);if(c==='drop')return;if(c==='gap')return refetch();sigSeq=s.seq;
    if(s.type==='regroup')g.regroup={id:s.id??null,seq:s.seq,lat:s.lat,lng:s.lng,note:s.note??null,at:s.at,by:s.by,byName:s.byName,expires:s.expires};
    else if(s.type==='regroup-clear'){if(clearMatches(g.regroup,s)){g.regroup=null;pinOpen=false;}}
    else if(s.type==='sos'&&s.login===me()&&['native','handing'].includes(sending?.phase)){sending={...sending,phase:'received',incident:s.id??null};g.sos=(g.sos||[]).filter(o=>o.login!==s.login).concat({id:s.id??null,seq:s.seq,login:s.login,name:nameOf(s.login),lat:s.lat,lng:s.lng,accuracy:s.accuracy??null,fixAt:s.fixAt??null,at:s.at,ackedBy:[]});}
    else if(s.type==='sos')g.sos=(g.sos||[]).filter(o=>o.login!==s.login).concat({id:s.id??null,seq:s.seq,login:s.login,name:nameOf(s.login),lat:s.lat,lng:s.lng,accuracy:s.accuracy??null,fixAt:s.fixAt??null,at:s.at,ackedBy:[]});
    // "Seen": someone acknowledged that SOS (only the one with that seq; a newer SOS starts unseen).
    else if(s.type==='sos-ack'){const o=(g.sos||[]).find(x=>x.login===s.login);if(applyAck(o,s)&&s.login===me()&&!embedded)notice('sos-ack',GUIDE_ICON.sos,`${s.ackedByName||'Someone'} has seen your SOS.`);}
    else if(s.type==='sos-clear'){const was=(g.sos||[]).find(o=>o.login===s.login&&clearMatches(o,s));
      if(was){g.sos=g.sos.filter(o=>o!==was);if(was.login===me())sending=null;
        notice('sos-clear',GUIDE_ICON.sos,`${was.login===me()?'Your':`${was.name}’s`} SOS was cleared by ${s.by===me()?'you':s.byName||'someone'}.`);}}
    tell(g,s);announce(g);renderSoon();
  }
  /** Before a snapshot replaces the group: a hello is the new baseline; an older snapshot keeps the newer signal state. */
  function adoptSnapshot(prev,snap,hello){
    // Ordered by (epoch, signalSeq): a snapshot from before a server restart never overrides the newer boot's state.
    const b=signalOrder(prev?{epoch:sigEpoch,seq:sigSeq}:{epoch:null,seq:0},snap,hello||!prev);
    if(b===null){snap.regroup=prev.regroup;snap.sos=prev.sos;return;}
    sigEpoch=b.epoch;sigSeq=b.seq;if(!Array.isArray(snap.sos))snap.sos=[];reconcile(snap);
    // The app catches up from snapshots too (after a reconnect or a relaunch); it ignores what it has already shown.
    for(const o of snap.sos)tell(snap,{type:'sos',...o,by:o.login,byName:o.name});
    if(snap.regroup&&serverNow()<snap.regroup.expires)tell(snap,{type:'regroup',...snap.regroup});
    announce(snap);
  }
  // Each SOS and regroup point alerts once (keyed by who and when: seqs start again after a server restart).
  function announce(g){
    for(const s of g.sos||[]){const key=`sos:${s.login}:${s.at}`;if(alerted.has(key))continue;alerted.add(key);
      if(s.login===me())continue;// the sender already knows; their row says it is active
      buzz('sos');}
    const r=g.regroup;if(r){const key=`regroup:${r.at}`;if(!alerted.has(key)){alerted.add(key);
      if(r.by!==me()&&serverNow()-r.at<15*60000){const text=`Regroup at the pin${r.byName?` · ${r.byName}`:''}${r.note?`: “${r.note}”`:''}${away(r)}`;
        buzz('regroup');notice('regroup',GUIDE_ICON.pin,text,true);}}}
  }

  // ---- checks every few seconds: the separation alert (lead and sweep), positions unverified ----
  // The auto sweep walks the route for everyone: worked out at most once every 2 s (each puck and row asks).
  let sweepMemo=null;
  const sweepOf=g=>{if(g.sweep?.login&&g.members.some(m=>m.login===g.sweep.login))return g.sweep.login;
    if(sweepMemo?.g===g&&Date.now()-sweepMemo.at<2000)return sweepMemo.login;
    const login=autoSweep(g.members.filter(m=>!m.lastSeen||serverNow()-m.lastSeen<=staleAfter(g)),route(),g.lead);sweepMemo={g,at:Date.now(),login};return login;};
  function check(){
    const g=G();if(!g)return;const now=serverNow(),reach=reachability(g.members,me(),now,staleAfter(g));
    const bad=positionsUnverified({streamDown:x.streamDown(),reach});
    if(bad!==unverified){unverified=bad;
      if(bad&&Date.now()-unverifiedBuzz>120000){unverifiedBuzz=Date.now();buzz('unverified');}}
    paintWarn(reach);
    if(!(isLead()||sweepOf(g)===me())||g.hike?.state==='idle')return;
    const out=separationAlerts({members:g.members,lead:g.lead,route:route(),threshold:g.sweep?.threshold||500,now:Date.now(),last:sepLast,skip:m=>!m.lastSeen||now-m.lastSeen>staleAfter(g)});
    if(!out.length)return;
    const text=out.length===1?`${out[0].name} is ${short(out[0].metres)} behind the lead (±${short(out[0].accuracy)}, ${out[0].along?'along the route':'straight line'})`:`${out.map(o=>o.name).join(', ')} are more than ${short(g.sweep?.threshold||500)} behind the lead`;
    buzz('separation');notice('separation',GUIDE_ICON.warn,text,true);
  }
  const warnText=reach=>x.streamDown()?'No live connection: what you see may be out of date.':`${reach.stale.length} of ${reach.stale.length+reach.reachable} people have sent nothing for over 2 minutes.`;
  function paintWarn(reach){warn.hidden=!unverified;if(!unverified)return;
    const i=el('span',{className:'gh-note-icon'});i.innerHTML=svg(GUIDE_ICON.warn,18);
    warn.replaceChildren(i,el('span',{},el('b',{textContent:'Positions unverified. '}),warnText(reach)));}

  // ---- SOS: a guarded hold (2 s, a ring fills) on your own avatar or the SOS button; never a single tap ----
  function hold(node,fire){
    let timer=null,start=null,fired=false;
    const cancel=()=>{if(timer){clearTimeout(timer);timer=null;holding=Math.max(0,holding-1);if(!holding)renderSoon();}node.classList.remove('holding');start=null;};
    const begin=(px,py)=>{if(timer)return;fired=false;start={x:px,y:py};holding++;node.classList.add('holding');
      timer=setTimeout(()=>{timer=null;holding=Math.max(0,holding-1);node.classList.remove("holding");fired=true;fire();renderSoon();},HOLD_MS);};
    node.addEventListener('pointerdown',e=>{if(!e.isPrimary||e.button>0)return;e.preventDefault();try{node.setPointerCapture(e.pointerId);}catch{}begin(e.clientX,e.clientY);});
    node.addEventListener('pointermove',e=>{if(start&&Math.hypot(e.clientX-start.x,e.clientY-start.y)>14)cancel();});
    for(const t of ['pointerup','pointercancel','lostpointercapture','blur'])node.addEventListener(t,cancel);
    node.addEventListener('contextmenu',e=>{e.preventDefault();e.stopPropagation();});
    node.addEventListener('keydown',e=>{if(e.key!=='Enter'&&e.key!==' ')return;e.preventDefault();if(!e.repeat)begin(0,0);});
    node.addEventListener('keyup',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();cancel();}});
    node.addEventListener('click',e=>{e.preventDefault();e.stopPropagation();if(fired){fired=false;return;}
      toast(say('Hold for 2 seconds to send an SOS with your position to everyone in the group.'));});
    return node;
  }
  async function position(){
    // {lat, lng, accuracy, fixAt (this device's clock, ms; null when the fix's own time is not known)}. Only real fix
    // times: this device's fixes, the fix time the server has for my shared position, or a fresh fix. Never a stand-in
    // such as when the server last heard from me.
    const f=myFix(),now=Date.now(),own=f?{...f,fixAt:Number.isFinite(f.at)?f.at:null}:null;
    if(own?.fixAt&&now-own.fixAt<30000)return own;
    const m=G()?.members.find(y=>y.login===me()),shared=m?.position?{...m.position,fixAt:Number.isFinite(m.fixAt)?toLocal(m.fixAt,offset()):null}:null;
    if(shared?.fixAt&&now-shared.fixAt<30000)return shared;
    const fresh=await new Promise(done=>{if(!navigator.geolocation)return done(null);
      navigator.geolocation.getCurrentPosition(p=>done({lat:p.coords.latitude,lng:p.coords.longitude,accuracy:p.coords.accuracy,fixAt:Number.isFinite(p.timestamp)?p.timestamp:null}),()=>done(null),{enableHighAccuracy:true,timeout:8000,maximumAge:15000});});
    return fresh||[own,shared].filter(Boolean).sort((a,b)=>(b.fixAt??-Infinity)-(a.fixAt??-Infinity))[0]||null;
  }
  // fixAt for the server (its clock), or null: a fix with no known time, or 9.5 min old or more, is sent without one
  // and is called the "last known position (time unknown)".
  const serverFixAt=p=>{const t=sendableFixAt(p?.fixAt,Date.now());return t===null?null:Math.min(serverNow(),Math.round(t+offset()));};
  // Inside the iPhone app the app sends the SOS: it keeps it on the phone and retries even with the page closed. The
  // page hands it over ({type:'groupSOS'}) and only shows what the server then has.
  // In a browser: one command id for every try, so a retry after a lost connection is never a second SOS. It keeps
  // trying (5 s, 10 s … every 30 s; after a 429, once the 10 s cooldown is over) until the server answers for that id,
  // it is cancelled, or this device leaves the group. Each try takes the newest fix. "Received" means the server's JSON
  // answer for this id, nothing less.
  async function sendSOS(){
    const g=G();if(!g||!SOS_ENABLED)return;// SOS sending ships in a later build: nothing is sent or posted to the app
    if(sending&&['locating','handing','native','waiting','checking'].includes(sending.phase)){toast('Your SOS is already on its way.');return;}
    clearTimeout(retry);clearTimeout(handTimer);if(!embedded)try{navigator.vibrate?.(80);}catch{}
    // In the app: handed over with a command id the app answers for ('group-sos-queued') once it has kept it. Until
    // then nothing claims it is on its way; no answer within 3 s, or a refusal, is shown as a failure. No coordinates
    // here: lat/lng null, and the app uses its own location.
    if(embedded){const s=sending={group:g.id,commandId:newId(),phase:'locating'};renderSoon();const p=await position();if(sending!==s)return;const fixAt=serverFixAt(p);
      Object.assign(s,{phase:'handing',lastKnown:!!p&&fixAt===null,staleMin:staleMinutes(p)});
      native({type:'groupSOS',groupId:g.id,commandId:s.commandId,lat:p?.lat??null,lng:p?.lng??null,accuracy:Number.isFinite(p?.accuracy)?p.accuracy:null,fixAt});
      handTimer=setTimeout(()=>{if(sending===s&&s.phase==='handing'){s.phase='failed';s.message='SOS could not be queued: the app did not answer. Call for help another way.';toast(s.message);renderSoon();}},3000);
      renderSoon();return;}
    const s=sending={group:g.id,commandId:newId(),phase:'locating',tries:0,message:'',dispatched:false,lastKnown:false,staleMin:0,incident:null};renderSoon();
    const attempt=async()=>{retry=null;if(sending!==s||G()?.id!==s.group)return;
      const p=await position();if(sending!==s)return;
      if(!p){s.phase='failed';s.message='There is no position yet, so the SOS could not be sent. Call for help another way.';toast(s.message);renderSoon();return;}
      const body={type:'sos',lat:p.lat,lng:p.lng,commandId:s.commandId},fixAt=serverFixAt(p);
      if(Number.isFinite(p.accuracy)&&p.accuracy>=0)body.accuracy=Math.min(100000,p.accuracy);
      if(fixAt!==null)body.fixAt=fixAt;s.lastKnown=fixAt===null;s.staleMin=staleMinutes(p);
      s.tries++;s.dispatched=true;// from here it may reach the server even if no answer comes back
      try{const r=await api(`live-groups/${s.group}/command`,'POST',body);if(sending!==s)return;
        if(!r||typeof r!=='object'||r.type!=='sos'||(r.duplicate!==true&&r.login!==me()))throw Object.assign(Error('No answer from the server.'),{status:0});
        // A repeat of this command id: the server had it, but it may have been cleared since. Check before saying more.
        if(r.duplicate){s.phase='checking';refetch();}
        else{s.phase='received';s.incident=r.id??null;onSignal(r);toast('SOS received by the server. Your group sees your location.');}}
      catch(e){if(sending!==s)return;
        if(e.status===429){s.phase='waiting';s.message='cooldown';retry=setTimeout(attempt,10500);}
        else if(e.status>=400&&e.status<500){s.phase='failed';s.message=`SOS not sent: ${e.message}`;toast(s.message);}
        else{s.phase='waiting';s.message='';retry=setTimeout(attempt,Math.min(30000,5000*s.tries));if(s.tries===1)toast('SOS waiting for a connection. It goes as soon as there is one.');}}
      renderSoon();};
    attempt();
  }
  // The app's answer to a hand-over: {commandId, ok, error}. A late "ok" (after the 3 s) still counts.
  window.addEventListener('group-sos-queued',e=>{const d=e.detail||{},s=sending;if(!s||!d.commandId||d.commandId!==s.commandId)return;
    clearTimeout(handTimer);
    if(d.ok===true){if(s.phase==='handing'||s.phase==='failed')s.phase='native';}
    else if(s.phase==='handing'){s.phase='failed';s.message=`SOS could not be queued: ${String(d.error||'the app refused it').slice(0,160)}. Call for help another way.`;toast(s.message);}
    renderSoon();});
  // How old the fix sent with an SOS was, in whole minutes (0 when under a minute or its time is unknown).
  const staleMinutes=p=>Number.isFinite(p?.fixAt)&&Date.now()-p.fixAt>=60000?Math.round((Date.now()-p.fixAt)/60000):0;
  /** This device's own SOS: where it is on its way, in words (null when there is none). */
  function sosStatus(){
    if(!sending||G()?.id!==sending.group)return null;const s=sending;
    const known=s.lastKnown?' It carries your last known position (time unknown).':s.staleMin?` Your location is ${s.staleMin} min old.`:'';
    if(s.phase==='locating')return {phase:s.phase,text:'SOS: getting your location…'};
    if(s.phase==='handing')return {phase:'waiting',text:'SOS: handing it to the app…'};
    if(s.phase==='native')return {phase:'waiting',text:`SOS queued in the app. It keeps trying until the server has it.${known}`};
    if(s.phase==='waiting')return {phase:s.phase,text:s.message==='cooldown'?'SOS waiting: an SOS was just sent, trying again after the 10-second cooldown':`SOS waiting for a connection · try ${s.tries}, trying again${known}`};
    if(s.phase==='checking')return {phase:'waiting',text:'The server already had this SOS. Checking whether it is still active…'};
    if(s.phase==='unconfirmed')return {phase:'waiting',text:'Retries stopped · delivery unconfirmed. Checking with the server…'};
    if(s.phase==='cleared')return {phase:'failed',text:'Your SOS was cleared. Send a new one if you still need help.'};
    if(s.phase==='failed')return {phase:s.phase,text:s.message};
    const o=G()?.sos?.find(x=>x.login===me());return {phase:s.phase,text:`SOS received by the server. Your group sees your location.${known} ${seenBy(o)}`};
  }
  // The sender's own state follows the server: a snapshot is the truth about whether my SOS (that incident, when its id
  // is known) is active.
  function reconcile(snap){
    if(!sending||sending.group!==snap.id)return;const s=sending,mine=(snap.sos||[]).find(o=>o.login===me()),next=senderPhase(s.phase,s.incident,mine);
    if(next===s.phase)return;
    if(next==='drop'){sending=null;toast(mine?'The server has your SOS: it is active. Clear it if you are safe.':'The server has no SOS from you.');return;}
    if(next==='received'&&s.phase==='checking')toast('SOS received by the server. Your group sees your location.');
    sending={...s,phase:next,incident:next==='received'?(mine.id??s.incident??null):s.incident??null};
  }
  // "Seen": tells the sender (and everyone) that you saw their SOS. Bound to the SOS shown (its sender and incident id),
  // once per SOS; the button then says so.
  const acked=o=>!!o?.ackedBy?.some(a=>a.login===me());
  function ackButton(o){
    const done=acked(o),b=el('button',{type:'button',className:'gh-sos-act gh-sos-ack'+(done?' done':''),textContent:done?'Seen ✓':'Seen',
      title:done?`You let ${o.name} know you have seen it`:`Let ${o.name} know you have seen their SOS`});
    b.setAttribute('aria-label',b.title);b.setAttribute('aria-pressed',String(done));b.dataset.key='ack-'+o.login;
    const shown={login:o.login,name:o.name,id:o.id??null,seq:o.seq};
    b.onclick=e=>{e.stopPropagation();ackSOS(shown);};return b;
  }
  async function ackSOS(shown){
    const cur=(G()?.sos||[]).find(x=>x.login===shown.login);
    if(!cur||!sameIncident(cur,shown.id,shown.seq)){toast(`${shown.name}’s SOS has changed. Look at the newest one.`);renderSoon();return;}
    if(shown.login===me()||acked(cur))return;
    const r=await call('command','POST',{type:'sos-ack',login:shown.login,...(shown.id?{id:shown.id}:{}),seq:shown.seq,commandId:newId()});if(r&&!r.duplicate)onSignal(r);else if(r)refetch();
  }
  async function clearSOS(login){
    const g=G();if(!g)return;const s=(g.sos||[]).find(o=>o.login===login);
    if(login===me()&&sending&&['failed','cleared'].includes(sending.phase)&&!s){sending=null;renderSoon();return;}
    if(login===me()&&sending&&sending.phase!=='received'){clearTimeout(retry);retry=null;clearTimeout(handTimer);const was=sending;
      // Once a request has gone out (or the app has it) it may have arrived: never say it was cancelled before receipt.
      if(was.dispatched||was.phase==='native'||was.phase==='handing'){if(was.phase==='native'||was.phase==='handing')native({type:'groupSOSCancel',groupId:g.id,commandId:was.commandId});
        sending={...was,phase:'unconfirmed'};toast('Retries stopped · delivery unconfirmed. Checking with the server.');refetch();renderSoon();return;}
      sending=null;if(!s){toast(was.phase==='failed'?'Dismissed.':'SOS cancelled. It was never sent.');renderSoon();return;}}
    if(!s)return;
    if(login!==me()&&!await ask({title:`Clear ${s.name}’s SOS?`,message:'Everyone’s SOS alert for them goes away. Clear it once they are safe.',confirm:'Clear SOS'}))return;
    if(login===me()){clearTimeout(retry);retry=null;}
    // Bound to that SOS (its incident id; seq on an older server): a newer SOS from the same person is never cleared.
    const r=await call('command','POST',{type:'sos-clear',login,...(s.id?{id:s.id}:{}),seq:s.seq,commandId:newId()});if(r&&!r.duplicate)onSignal(r);else if(r)refetch();
  }

  // ---- regroup, turnaround, sweep ----
  async function sendRegroup(at){
    const g=G();if(!g)return;const p=at||await position();if(!p){toast('There is no position yet. Long-press the map to put the regroup point there.');return;}
    const text=draft.note.replace(PLAIN,' ').trim().slice(0,80),r=await call('command','POST',{type:'regroup',lat:p.lat,lng:p.lng,...(text?{note:text}:{}),commandId:newId()});
    if(!r)return;if(!r.duplicate)onSignal(r);draft.note='';panel=null;toast('Regroup point set. Everyone in the group was told.');renderSoon();
  }
  async function clearRegroup(){const now=liveRegroup(G());if(!now)return;
    const r=await call('command','POST',{type:'regroup-clear',...(now.id?{id:now.id}:{}),seq:now.seq,commandId:newId()});if(r&&!r.duplicate)onSignal(r);else if(r)refetch();pinOpen=false;renderSoon();}
  async function setTurnaround(clear=false){
    const t=clear?null:nextClockTime(draft.time,Date.now());if(!clear&&!t){toast('Choose a time first.');return;}
    const r=await call('command','POST',{type:'turnaround',at:t===null?null:new Date(t).toISOString(),commandId:newId()});
    if(r?.group){adopt(r.group);if(!clear)toast(`Turnaround at ${hhmm(t)}. Everyone sees the countdown.`);}
  }
  async function setSweep(change){const r=await call('command','POST',{type:'sweep',...change,commandId:newId()});if(r?.group)adopt(r.group);}

  // ---- the guide row in the group pane, and its panels ----
  const toggle=name=>{panel=panel===name?null:name;renderSoon();};
  const liveRegroup=g=>g?.regroup&&serverNow()<g.regroup.expires?g.regroup:null;
  function paneParts(){
    const g=G();if(!g)return [];const lead=isLead(),st=sosStatus(),mine=(g.sos||[]).some(s=>s.login===me())||st&&st.phase!=='failed',r=liveRegroup(g);
    const sos=!SOS_ENABLED&&!mine?null:mine?iconButton('g-sos',GUIDE_ICON.sos,'Cancel my SOS',()=>clearSOS(me()),{className:'gh-sos-button active'})
      :hold(iconButton('g-sos',GUIDE_ICON.sos,say('Send an SOS: hold for 2 seconds'),null,{className:'gh-sos-button'}),sendSOS);
    if(sos&&!mine)sos.append(el('span',{className:'gh-hold-ring'}));
    const out=[el('div',{className:'gh-guide'},
      iconButton('g-regroup',GUIDE_ICON.pin,r?'Regroup point: move or clear it':'Set a regroup point',()=>toggle('regroup'),{className:r?'set':'',pressed:panel==='regroup',locked:!canCommand(),hint:`Only the lead (${g.leadName}) can set a regroup point.`}),
      iconButton('g-turnaround',GUIDE_ICON.clock,g.turnaround?`Turnaround at ${hhmm(toLocal(g.turnaround.at,offset()))}`:'Set a turnaround time',()=>toggle('turnaround'),{className:g.turnaround?'set':'',pressed:panel==='turnaround',locked:!lead,hint:'Only the lead can set the turnaround time.'}),
      iconButton('g-sweep',GUIDE_ICON.sweep,'Sweep and separation alert',()=>toggle('sweep'),{pressed:panel==='sweep',locked:!lead,hint:'Only the lead can choose the sweep.'}),
      sos)];
    if(st){const line=el('p',{className:'gh-sos-status '+st.phase,textContent:st.text});line.setAttribute('role','status');out.push(line);}
    if(panel==='regroup'&&canCommand())out.push(regroupPanel(g,r));
    if(panel==='turnaround'&&lead)out.push(turnaroundPanel(g));
    if(panel==='sweep'&&lead)out.push(sweepPanel(g));
    return out;
  }
  const keyed=(node,key)=>{node.dataset.key=key;return node;};
  function regroupPanel(g,r){
    const box=el('div',{className:'gh-sub'},el('h4',{textContent:'Regroup point'}));
    if(r)box.append(el('p',{className:'helper',textContent:`Set by ${r.by===me()?'you':r.byName} ${ago(serverNow()-r.at)}${r.note?`: “${r.note}”`:''}`}));
    const input=keyed(el('input',{type:'text',maxLength:80,className:'gh-name',placeholder:'Note (optional), e.g. Wait at the bridge',value:draft.note}),'g-note');input.setAttribute('aria-label','Regroup note');
    input.oninput=()=>{draft.note=input.value;};
    const here=keyed(el('button',{type:'button',className:'primary',textContent:r?'Move here':'Pin at my position',onclick:()=>sendRegroup()}),'g-pin-here');
    const row=el('div',{className:'gh-row'},here);
    if(r)row.append(keyed(el('button',{type:'button',className:'secondary',textContent:'Clear',onclick:clearRegroup}),'g-pin-clear'));
    box.append(input,row,el('p',{className:'helper',textContent:say('Or right-click or long-press the map and choose the regroup pin to put it there.')}));
    return box;
  }
  function turnaroundPanel(g){
    const at=g.turnaround?toLocal(g.turnaround.at,offset()):null;
    draft.time||=inputTime(at??Math.ceil((Date.now()+2*3600000)/900000)*900000);
    const box=el('div',{className:'gh-sub'},el('h4',{textContent:'Turnaround time'}),
      el('p',{className:'helper',textContent:at?`Set for ${hhmm(at)}${at>Date.now()?`, in ${duration(at-Date.now())}`:''}. Everyone sees the countdown; it turns amber 30 minutes before and red 10 minutes before.`:'Everyone sees a countdown to it, or to sunset when that comes first.'}));
    const input=keyed(el('input',{type:'time',className:'gh-name gh-time',value:draft.time}),'g-time');input.setAttribute('aria-label','Turnaround time');
    input.oninput=()=>{draft.time=input.value;};
    const row=el('div',{className:'gh-row'},input,keyed(el('button',{type:'button',className:'primary',textContent:'Set',onclick:()=>setTurnaround()}),'g-time-set'));
    if(at)row.append(keyed(el('button',{type:'button',className:'secondary',textContent:'Clear',onclick:()=>{draft.time='';setTurnaround(true);}}),'g-time-clear'));
    box.append(row);return box;
  }
  function sweepPanel(g){
    const auto=autoSweep(g.members,route(),g.lead),autoName=auto?nameOf(auto):null;
    const who=keyed(el('select',{className:'gh-name gh-select'}),'g-sweep-who');who.setAttribute('aria-label','Sweep');
    who.append(el('option',{value:'',textContent:`Auto: last along the route${autoName?` (now ${autoName})`:''}`}),...g.members.map(m=>el('option',{value:m.login,textContent:m.login===me()?`${m.name} (you)`:m.name})));
    who.value=g.sweep?.login||'';who.onchange=()=>setSweep({login:who.value||null});
    const gap=keyed(el('select',{className:'gh-name gh-select'}),'g-sweep-gap');gap.setAttribute('aria-label','Alert when someone is this far behind the lead');
    const now=g.sweep?.threshold||500;for(const t of [...new Set([...THRESHOLDS,now])].sort((a,b)=>a-b))gap.append(el('option',{value:String(t),textContent:`${short(t)} behind`}));
    gap.value=String(now);gap.onchange=()=>setSweep({threshold:Number(gap.value)});
    return el('div',{className:'gh-sub'},el('h4',{textContent:'Sweep'}),el('div',{className:'gh-row'},who),el('div',{className:'gh-row'},gap),
      el('p',{className:'helper',textContent:'Alert when someone falls this far behind the lead.'}));
  }

  // ---- what shows on the screen: SOS rows, the countdown chip, the regroup pin (2D and 3D) ----
  function sunsetAt(g){
    const p=myFix()||g.members.find(m=>m.login===me())?.position||g.members.find(m=>m.login===g.lead)?.position||g.members.find(m=>m.position)?.position;if(!p)return NaN;
    const now=Date.now();if(sun&&now<sun.until&&Math.abs(sun.lat-p.lat)<.1&&Math.abs(sun.lng-p.lng)<.1&&sun.t>=now)return sun.t;
    sun={lat:p.lat,lng:p.lng,t:nextSunset(now,p.lat,p.lng),until:now+600000};return sun.t;
  }
  function paint(){
    const g=G();
    // SOS rows: rebuilt only when what they say changes, so a tap on Show or Clear is never lost to a redraw.
    const list=g?.sos||[],st=g?sosStatus():null,sig=JSON.stringify([list.map(s=>[s.login,s.at,s.name,s.fixAt,s.accuracy,s.ackedBy]),isLead(),me(),Math.floor(serverNow()/30000),st]);
    if(sig!==sosSig){sosSig=sig;sosBox.replaceChildren(...(embedded?(st?.phase==='failed'?[pendingRow(st)]:[]):[...(st&&!list.some(s=>s.login===me())?[pendingRow(st)]:[]),...list.map(sosRow)]));}
    if(!g){warn.hidden=true;chip.hidden=true;chipSig='';return paintPin(null);}
    const hiking=g.hike?.state==='running'||g.hike?.state==='paused',now=Date.now();
    const c=countdownChoice({turnaround:g.turnaround?toLocal(g.turnaround.at,offset()):NaN,sunset:hiking?sunsetAt(g):NaN,now});
    const cs=c?JSON.stringify([c.kind,c.level,Math.ceil(c.left/60000)]):'';
    if(cs!==chipSig){chipSig=cs;chip.hidden=!c;
      if(c){const turn=c.kind==='turnaround',text=c.left<=0?(turn?'Turn around now':'Sunset'):`${turn?'Turn around':'Sunset'} in ${duration(c.left)}`;
        chip.className='gh-chip '+c.level;chip.innerHTML=svg(turn?GUIDE_ICON.clock:GUIDE_ICON.sun,16);chip.append(el('span',{textContent:text}),el('small',{textContent:hhmm(c.at)}));
        const label=`${turn?`Turnaround time ${hhmm(c.at)}`:`Sunset ${hhmm(c.at)}`}: ${c.left<=0?'now':`in ${duration(c.left)}`}`;chip.setAttribute('aria-label',label);chip.title=label;chip.setAttribute('role','timer');}}
    paintPin(liveRegroup(g));
  }
  /** "location 3 min old · ±12 m" for an SOS. */
  const sosFix=s=>`${fixAge(s.fixAt,serverNow())}${Number.isFinite(s.accuracy)?` · ±${short(s.accuracy)}`:' · accuracy unknown'}`;
  function pendingRow(st){
    const row=el('div',{className:'gh-sos mine pending'}),i=el('span',{className:'gh-note-icon'});i.innerHTML=svg(GUIDE_ICON.sos,20);
    row.append(i,el('span',{className:'gh-sos-text'},el('b',{textContent:st.phase==='failed'?(sending?.phase==='cleared'?'SOS cleared':'SOS not sent'):'Your SOS is on its way'}),el('small',{textContent:st.text})));
    const x=el('button',{type:'button',className:'gh-sos-act gh-sos-clear',textContent:st.phase==='failed'?'OK':'Cancel',title:st.phase==='failed'?'Dismiss':'Cancel your SOS'});x.setAttribute('aria-label',x.title);x.onclick=()=>clearSOS(me());row.append(x);
    return row;
  }
  function sosRow(s){
    const mine=s.login===me(),row=el('div',{className:'gh-sos'+(mine?' mine':'')}),i=el('span',{className:'gh-note-icon'});i.innerHTML=svg(GUIDE_ICON.sos,20);
    const st=mine?sosStatus():null;
    row.append(i,el('span',{className:'gh-sos-text'},el('b',{textContent:mine?'Your SOS is active':`SOS · ${s.name}`}),
      el('small',{textContent:mine?(st?.phase==='received'?st.text:`Received by the server. Your group sees your location. ${seenBy(s)}`):`Sent ${ago(serverNow()-s.at)}${away(s)}`}),
      el('small',{textContent:mine?sosFix(s):`${sosFix(s)} · ${seenBy(s)}`})));
    const show=el('button',{type:'button',className:'gh-sos-act',title:`Show ${mine?'your SOS':`${s.name}’s SOS`} on the map`});show.innerHTML=svg(GUIDE_ICON.locate,20);show.setAttribute('aria-label',show.title);
    show.onclick=()=>{map.setView([s.lat,s.lng],Math.max(map.getZoom(),15));};row.append(show);
    if(!mine)row.append(ackButton(s));
    if(mine||isLead()){const clear=el('button',{type:'button',className:'gh-sos-act gh-sos-clear',textContent:mine?'Cancel':'Clear',title:mine?'Cancel your SOS':`Clear ${s.name}’s SOS`});clear.setAttribute('aria-label',clear.title);clear.onclick=()=>clearSOS(s.login);row.append(clear);}
    return row;
  }
  // The regroup pin: a round badge centred on the point (so it sits on the ground in 3D too); a tap shows who set it.
  function pinNode(r,for3D){
    const node=el('div',{className:'gh-pin'+(pinOpen?' open':'')});node.setAttribute('role','button');node.tabIndex=0;
    const label=`Regroup point, set by ${r.by===me()?'you':r.byName} ${ago(serverNow()-r.at)}${r.note?`: ${r.note}`:''}`;node.setAttribute('aria-label',label);node.title=label;node.setAttribute('aria-expanded',String(pinOpen));
    const badge=el('span',{className:'gh-pin-badge'});badge.innerHTML=svg(GUIDE_ICON.pin,22);node.append(badge);
    if(pinOpen){const card=el('div',{className:'gh-card gh-pin-card'},el('b',{textContent:'Regroup here'}),el('small',{textContent:`${r.by===me()?'You':r.byName} · ${ago(serverNow()-r.at)}${away(r)}`}));
      if(r.note)card.append(el('p',{className:'gh-card-note',textContent:r.note}));
      if(canCommand()){const c=el('button',{type:'button',className:'secondary',textContent:'Clear'});c.onclick=e=>{e.stopPropagation();clearRegroup();};card.append(c);}
      card.addEventListener('click',e=>e.stopPropagation());node.append(card);}
    const flip=e=>{e?.stopPropagation?.();pinOpen=!pinOpen;pinSig='';paint();};
    node.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();flip();}};
    if(for3D)node.addEventListener('click',flip);
    return node;
  }

  function paintPin(r){
    if(!r){if(pin){pin.remove();pin=null;}pinOpen=false;pinSig='';tools?.setOverlay3D('group-pins',null);return;}
    const sig=JSON.stringify([r.at,r.lat,r.lng,pinOpen,Math.floor(serverNow()/30000),canCommand()]);if(sig===pinSig)return;pinSig=sig;
    if(!pin){pin=L.marker([r.lat,r.lng],{icon:L.divIcon({className:'gh-marker',html:pinNode(r),iconSize:[44,44]}),keyboard:false,zIndexOffset:60}).addTo(map);
      pin.on('click',()=>{pinOpen=!pinOpen;pinSig='';paint();});}
    else{pin.setLatLng([r.lat,r.lng]);const holder=pin.getElement?.()||pin._element;holder?.replaceChildren(pinNode(r));}
    tools?.setOverlay3D('group-pins',{lines:[],markers:[{lng:r.lng,lat:r.lat,z:8,key:sig,make:()=>pinNode(r,true)}]});
  }
  // The map's own menu (right-click or long-press, 2D and 3D): a regroup pin there, for whoever may set one.
  window.addEventListener('point-menu',e=>{if(!G()||!canCommand())return;
    e.detail.add({icon:svg(GUIDE_ICON.pin,22),label:'Regroup here',title:'Set the group’s regroup point here',className:'gh-pm-regroup',fn:()=>sendRegroup({lat:e.detail.p.lat,lng:e.detail.p.lng})});});

  /** The group is gone from this device: nothing of this is left behind (pins, alerts, timers). */
  function clear(){
    clearTimeout(retry);retry=null;clearTimeout(handTimer);sending=null;clearTimeout(noteTimer);note.hidden=true;warn.hidden=true;chip.hidden=true;
    sigEpoch=null;sigSeq=0;panel=null;draft={note:'',time:''};alerted=new Set();sepLast=new Map();unverified=false;sun=null;sosSig='';chipSig='';
    sosBox.replaceChildren();paintPin(null);
  }
  return {stack,onSignal,adopt:adoptSnapshot,check,paint,paneParts,hold,sendSOS,clearSOS,sweepOf,clear,
    sosOf:login=>(G()?.sos||[]).find(s=>s.login===login)||null,sosFix,ackButton,seenBy,busy:()=>holding>0,
    resetPanel:()=>{panel=null;}};
}
