// Route editor and route detail use the same panel above either map.
import {recgovCard} from './recgov.js';
import {formatLength as defaultFormatLength} from './units.js';
import {openCalendar} from './date-picker.js';
// Live availability (server.mjs /api/permit-availability, Recreation.gov's own feed): a permit's id from its booking link,
// one request per permit and month (kept here a few minutes too), and a day's state for the calendar's dots.
// The booking grid opens on the entry date with ?date=YYYY-MM-DD.
export const bookingWithDate=(url,date)=>typeof url==='string'&&/^https:\/\/www\.recreation\.gov\/permits\/\d{1,12}\/registration\/detailed-availability$/.test(url)&&typeof date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(date)?url+'?date='+date:url;
const permitIdOf=url=>/^https:\/\/www\.recreation\.gov\/permits\/(233262|445860)(?:\/registration\/detailed-availability)?\/?$/.exec(url)?.[1]||'';
const liveCache=new Map();
function liveMonth(api,permit,month){const key=permit+'/'+month,hit=liveCache.get(key);if(hit&&Date.now()-hit.at<5*60000)return hit.value;
  if(liveCache.size>=48)liveCache.delete(liveCache.keys().next().value);
  const value=api('permit-availability?permit='+permit+'&month='+month).catch(()=>({}));liveCache.set(key,{at:Date.now(),value});return value;}
// The next days with spots left at an entrance, from today: months are asked one at a time (each answer is shared
// and cached), stopping at the first `limit` days or after `months` months. [] when nothing is counted (off, or out of season).
export async function openDates(api,permit,entrance,today,limit=3,months=7){
  const out=[];let [y,m]=today.split('-').map(Number);
  for(let i=0;i<months&&out.length<limit;i++){const month=y+'-'+String(m).padStart(2,'0');
    const days=(await liveMonth(api,permit,month))?.entrances?.[entrance]?.days;
    if(days)for(const [date,v] of Object.entries(days).sort(([a],[b])=>a<b?-1:1))if(date>=today&&v.remaining>0&&out.length<limit)out.push({date,...v});
    if(++m>12){m=1;y++;}}
  return out;}
// Why a month of the entry-date calendar has no counts (or only some): not released yet, no quota, or released part way.
export function monthNote(r,days,month){
  const [y,m]=month.split('-').map(Number),last=month+'-'+String(new Date(Date.UTC(y,m,0)).getUTCDate()).padStart(2,'0');
  if(!r.released)return 'Not released yet. Dates open 6 months ahead.';
  const listed=Object.values(days||{});
  if(!listed.length&&!r.quota)return 'No quota this month.';
  if(listed.length&&listed.every(v=>v.nr)){const first=listed.map(v=>v.release).filter(Boolean).sort()[0];return 'Not yet released'+(first?'. Opens '+releaseText(first):'')+'.';}
  if(r.released<last)return 'Released through '+new Date(r.released+'T12:00Z').toLocaleDateString([],{weekday:'short',month:'short',day:'numeric',timeZone:'UTC'})+'. Later dates open 6 months ahead.';
  return '';}
// When a not-yet-released day opens on Recreation.gov, in Pacific time ("Thu, Mar 18, 7 AM").
export const releaseText=iso=>new Date(iso).toLocaleString('en-US',{weekday:'short',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZone:'America/Los_Angeles'}).replace(':00','');
export const dayText=v=>v.nr?'Not yet released'+(v.release?' · opens '+releaseText(v.release):''):v.remaining>0?v.remaining+' of '+v.total+' left':'Full';
export const dayState=d=>!d?null:d.nr?'nr':d.remaining<=0?'full':d.remaining<=Math.max(2,Math.ceil(d.total*.2))?'few':'open';
// Entry dates are Pacific civil dates (both supported permits are in California).
const pacificDay=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'});
const civil=(date,options)=>new Date(date).toLocaleDateString([],{timeZone:'UTC',...options});
// The week shown on the permit card: seven days around the entry date, from today on, kept inside the entry date's
// month so it is drawn from the one answer the card already has (no further request).
export function weekAround(entryDate,today=''){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(entryDate)||entryDate<today)return [];
  const [y,m,d]=entryDate.split('-').map(Number),last=new Date(Date.UTC(y,m,0)).getUTCDate(),from=today.slice(0,7)===entryDate.slice(0,7)?Number(today.slice(8)):1;
  const start=Math.max(from,Math.min(d-3,last-6)),end=Math.min(last,start+6),out=[];
  for(let n=start;n<=end;n++)out.push(entryDate.slice(0,8)+String(n).padStart(2,'0'));
  return out;
}
// The closest day with room (the earlier one on a tie), for when the chosen day is full.
export function nearestOpen(days,entryDate,today=''){
  let best=null;const at=Date.parse(entryDate);
  for(const [date,v] of Object.entries(days||{})){if(date<today||!(v?.remaining>0))continue;const gap=Math.abs(Date.parse(date)-at);
    if(!best||gap<best.gap||gap===best.gap&&date<best.date)best={date,gap,remaining:v.remaining,total:v.total};}
  return best&&{date:best.date,remaining:best.remaining,total:best.total};
}
// Other entrances by this start, on the same permit, with room on that day (nearest first, as the choices are).
export function roomNearby(choices,entrances,entrance,date,permit){
  return (choices||[]).filter(c=>c.code&&c.code!==entrance&&(!c.url||permitIdOf(c.url)===permit)&&entrances?.[c.code]?.days?.[date]?.remaining>0)
    .slice(0,2).map(c=>({id:c.id,name:c.name,code:c.code,remaining:entrances[c.code].days[date].remaining}));
}
// A full date arms the watch. The checker observes openings, and route saves remove obsolete watches.
// Resolves true when an opening would reach a phone (the card then shows a bell); nothing for a route that is not watched.
const watchSent=new WeakMap();
export function syncFullWatch(api,route,permit,entrance,checkedAt){
  if(!route.id||!route.updatedAt||route.sharedBy||route.grantId||!route.entryDate)return;
  let sent=watchSent.get(route);if(sent?.version!==route.updatedAt)watchSent.set(route,sent={version:route.updatedAt,keys:new Map()});
  const key=[permit,entrance,route.entryDate].join('/'),had=sent.keys.get(key);if(had?.at===checkedAt)return had.job;
  const job=api('permit-watch','PUT',{route:route.id,permit,entrance,date:route.entryDate,updatedAt:route.updatedAt}).then(r=>{
    if(r?.watching===true)globalThis.webkit?.messageHandlers?.routecrafter?.postMessage({type:'permitWatch'});
    return r?.watching===true;
  })
    .catch(()=>{if(sent.keys.get(key)?.job===job)sent.keys.delete(key);return false;});
  sent.keys.set(key,{at:checkedAt,job});return job;
}
const BELL='<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10.5 20a1.7 1.7 0 0 0 3 0"/></svg>';
const el=(tag,props={},...kids)=>{const n=Object.assign(document.createElement(tag),props);n.append(...kids.filter(k=>k!=null));return n;};
const link=(href,text)=>el('a',{href,target:'_blank',rel:'noopener noreferrer',className:'permit-link',textContent:text});
const button=(text,onclick)=>el('button',{type:'button',textContent:text,onclick});
export function tripOf(route,metres){return route.trip||(metres>24000?'overnight':'day');}
export function permitPoints(points,outAndBack){const pts=outAndBack?points.slice(0,Math.ceil(points.length/2)+1):points,k=Math.max(1,Math.ceil(pts.length/2500));
  return pts.filter((_,i)=>i%k===0||i===pts.length-1).map(p=>({lat:p.lat,lng:p.lng}));}
export function permitQuery(route,points,trip){return {points,overnight:trip==='overnight',permitEntry:route.permitEntry,entryDate:route.entryDate};}

function download(name,type,value){const url=URL.createObjectURL(new Blob([value],{type})),a=el('a',{href:url,download:name});
  document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);}
const stamp=iso=>iso.replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z');
const escapeICS=s=>s.replaceAll('\\','\\\\').replace(/\r\n|\r|\n/g,'\\n').replace(/[,;]/g,m=>'\\'+m);
export function deadlineICS(item,d,entryDate){
  const title=item.permit+' — '+d.label,lines=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Route Crafter//Permits//EN','BEGIN:VEVENT',
    'UID:'+item.id+'-'+entryDate+'-'+d.date+'-'+d.label.replace(/[^a-z0-9]/gi,'')+'@route-crafter','DTSTAMP:'+stamp(new Date().toISOString()),
    d.at?'DTSTART:'+stamp(d.at):'DTSTART;VALUE=DATE:'+stamp(d.date),'SUMMARY:'+escapeICS(title),'DESCRIPTION:'+escapeICS('Entry date '+entryDate+'. '+(item.trail||item.permit)),
    'URL:'+item.calendar.source,'BEGIN:VALARM','TRIGGER:-P1D','ACTION:DISPLAY','DESCRIPTION:'+escapeICS(title),'END:VALARM','END:VEVENT','END:VCALENDAR'];
  // RFC 5545 folds at 75 octets, including the continuation space.
  const enc=new TextEncoder();return lines.map(s=>{let out='',n=0;for(const ch of s){const bytes=enc.encode(ch).length;if(n+bytes>75){out+='\r\n ';n=1;}out+=ch;n+=bytes;}return out;}).join('\r\n')+'\r\n';
}
function calendar(item,entryDate){const c=item.calendar;
  const list=el('div',{className:'permit-calendar'},el('strong',{textContent:'Deadlines for entry on '+entryDate}));
  for(const d of c.deadlines){const date=d.at?new Date(d.at).toLocaleString(undefined,{timeZone:c.zone,month:'short',day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'}):d.date;
    const b=button('Add to calendar',()=>download('permit-deadline.ics','text/calendar;charset=utf-8',deadlineICS(item,d,entryDate)));
    b.setAttribute('aria-label',d.label+' · '+date+' · Download .ics');list.append(el('div',{},d.label+' · '+date+' ',b));}
  if(c.note)list.append(el('p',{textContent:c.note}));
  list.append(link(c.source,'Published schedule · checked '+c.checked+' ↗'));return list;
}
const noteWrites=new Map();
// Load only on owner request. Neither the form nor its responses are attached to a route or a browser draft.
function privateNote(api,routeId,item){
  const box=el('details',{className:'permit-private'},el('summary',{textContent:'Private permit progress'})),body=el('div');box.append(body);
  const path='routes/'+encodeURIComponent(routeId)+'/permit-notes/'+encodeURIComponent(item.id);
  let generation=0;
  box.ontoggle=async()=>{const gen=++generation;body.replaceChildren();if(!box.open)return;body.textContent='Loading…';
    try{await noteWrites.get(path)?.catch(()=>{});if(gen!==generation)return;
      let note=await api(path);if(gen!==generation)return;
      const status=el('select'),confirmation=el('input',{type:'text',maxLength:120,autocomplete:'off',value:note.confirmation});
      for(const s of ['','Applied','Claimed','Printed'])status.append(el('option',{value:s,textContent:s||'Not started'}));status.value=note.status;
      const feedback=el('small',{role:'status'}),save=button('Save private note',async()=>{
        feedback.textContent='';save.disabled=status.disabled=confirmation.disabled=true;
        const write=api(path,'PUT',{status:status.value,confirmation:confirmation.value,version:note.version});noteWrites.set(path,write);
        try{note=await write;confirmation.value=note.confirmation;feedback.textContent='Saved.';}
        catch(e){feedback.textContent=e.message;}finally{if(noteWrites.get(path)===write)noteWrites.delete(path);save.disabled=status.disabled=confirmation.disabled=false;}
      });
      confirmation.oninput=status.onchange=()=>{feedback.textContent='';};
      body.replaceChildren(el('label',{},'Progress ',status),el('label',{},'Private confirmation number ',confirmation),save,feedback,
        button('Export private note',()=>download('private-permit-note.txt','text/plain',item.permit+'\n'+status.value+'\nConfirmation: '+confirmation.value+'\n')));
    }catch(e){if(gen===generation)body.textContent=e.message;}
  };return box;
}

export function permitsAccordion(state,{route,trip,formatLength=defaultFormatLength,onChange,onEdit,open,api,watchSaved=true}){
  const items=state.items||[],needed=items.filter(i=>i.need==='needed').length,check=items.length-needed;
  const noWild=state.sources?.wilderness===false,noEntry=state.sources?.recgov===false,partial=noWild||noEntry;
  const counts=[needed&&needed+' needed',check&&check+' may be needed'].filter(Boolean);
  if(partial)counts.push('Incomplete check');
  const sum=state.loading?'Checking…':state.failed?'Unavailable right now':counts.join(' · ')||'None found';
  const summary=el('summary',{},el('span',{className:'permits-title',textContent:'Permits'}),el('span',{className:'permits-sum'+(needed?' needed':''),textContent:sum}));
  let tripControl;
  if(onChange){
    tripControl=el('div',{className:'segmented permits-trip',role:'group'});tripControl.setAttribute('aria-label','Trip length');
    for(const [v,label] of [['day','Day hike'],['overnight','Overnight']]){
      const b=button(label,()=>onChange('trip',v));
      b.classList.toggle('selected',trip===v);b.setAttribute('aria-pressed',String(trip===v));tripControl.append(b);
    }
  }else tripControl=el('b',{textContent:trip==='overnight'?'Overnight':'Day hike'});
  const body=el('div',{className:'permits-body'},el('div',{className:'permit-controls'},tripControl,route.trip?null:el('small',{textContent:'Estimated from distance'})));

  // The entry date beside its label; the calendar marks open and full days for the permit this route needs.
  // Live counts follow every entrance on a permit Recreation.gov counts, not only the ones the check could confirm: a
  // quota on the entry date there is itself the confirmation (the card then says so).
  const counted=i=>!!(i.entrance&&permitIdOf(i.url));
  const watched=items.find(i=>i.need==='needed'&&counted(i))||items.find(counted);
  const short={weekday:'short',month:'short',day:'numeric'},shownDate=route.entryDate?civil(route.entryDate,short):'',today=pacificDay.format(new Date());
  const dateButton=el('button',{type:'button',className:'time-button secondary',disabled:!onChange});
  dateButton.innerHTML='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>';
  dateButton.append(shownDate||'Set');dateButton.setAttribute('aria-label','Entry date: '+(shownDate||'not set'));
  dateButton.onclick=()=>openCalendar({value:route.entryDate||'',title:'Entry date',dateOnly:true,onDone:v=>onChange('entryDate',v),onClear:route.entryDate?()=>onChange('entryDate',''):null,fromToday:true,
    // No fixed note: each month's own note comes with its live counts, so a server without the availability feed
    // (PERMIT_AVAILABILITY off) says nothing about live availability.
    ...(watched&&api?{
      // With no date yet, open on the first month that has spots (December has no quota at all).
      fullAction:{label:'Watch for an opening',run:v=>onChange('entryDate',v)},
      jumpTo:route.entryDate?null:openDates(api,permitIdOf(watched.url),watched.entrance,today,1).then(a=>a[0]?.date.slice(0,7)||null),marks:async(y,m0)=>{const month=y+'-'+String(m0+1).padStart(2,'0');
      const r=await liveMonth(api,permitIdOf(watched.url),month),days=r?.entrances?.[watched.entrance]?.days||{};
      return {...Object.fromEntries(Object.entries(days).map(([d,v])=>[d,{state:dayState(v),text:dayText(v)}])),
        ...(r?.checkedAt?{note:monthNote(r,days,month)}:{})};}}:{})});
  if(onChange||shownDate)body.append(el('div',{className:'entry-date-row'},el('span',{className:'time-label',textContent:'Entry date'}),onChange?dateButton:el('b',{textContent:shownDate})));
  if(onEdit)body.append(el('button',{type:'button',className:'secondary',textContent:'Edit trip details',onclick:onEdit}));
  if(noWild)body.append(el('p',{textContent:'Wilderness boundaries weren’t checked.'}));
  if(noEntry)body.append(el('p',{textContent:"Permit entrances weren't checked. Recreation.gov entrance data is unavailable."}));
  if(state.entryMissing)body.append(el('p',{textContent:'The saved entrance is unavailable near this start. Review the suggested entrance.'}));
  const choices=state.choices||[],entry=state.entry;
  if(onChange&&(choices.length||route.permitEntry)){
    const select=el('select',{onchange:()=>onChange('permitEntry',select.value)},el('option',{value:'',textContent:'Use suggested entrance'}));
    for(const e of choices)select.append(el('option',{value:e.id,textContent:e.name+(Number.isFinite(e.metres)?' · '+formatLength(e.metres):'')}));
    if(state.entryMissing)select.append(el('option',{value:route.permitEntry,textContent:'Saved entrance unavailable',disabled:true}));
    select.value=route.permitEntry&&!state.entryMissing&&entry?entry.id:route.permitEntry||'';body.append(el('label',{},'Entry trailhead ',select));
  }
  if(entry)body.append(el('details',{className:'permit-entrance'},el('summary',{textContent:(route.permitEntry&&!state.entryMissing?'Selected':'Suggested')+' entrance · '+entry.name+(Number.isFinite(entry.metres)?' · '+formatLength(entry.metres)+' from start':'')}),recgovCard(entry,{link:false,api})));
  const list=el('ul',{className:'permits-list'});
  if(state.failed||state.loading||!items.length&&!partial)list.append(el('li',{className:'permits-empty',textContent:state.failed?'Permit check unavailable right now.':state.loading?'Checking…':'No known permit zone'}));
  for(const i of items){
    const li=el('li',{className:'permit '+i.need},el('strong',{textContent:i.permit}),el('span',{className:'permit-need',textContent:i.need==='needed'?'Needed':'May be needed'}));
    for(const r of i.reasons)li.append(el('p',{},el('b',{textContent:r.title+' · '}),r.why));
    // The link opens the permit's booking grid; it cannot pick the entrance or date, so they are named here to choose there.
    const day=shownDate;
    if(i.trail)li.append(el('p',{className:'permit-pick'},i.need==='needed'?'Choose ':'Possible entry ',el('b',{textContent:'“'+i.trail+'”'}),day&&i.need==='needed'?' for '+day+'.':'.'));
    const book=i.url?link(bookingWithDate(i.url,route.entryDate),i.url.startsWith('https://www.recreation.gov/')?'Book on Recreation.gov ↗':'Rules and permits ↗'):null;
    // Live, from the one answer for the entry date's month (nothing shown when Recreation.gov has no count): the week
    // around the entry date (a tap on a day makes it the entry date), how many of the entrance's spots are left that
    // day, and when it is full the nearest day with room and the other entrances by this start that have room.
    if(api&&route.entryDate&&counted(i)){const {entryDate,updatedAt}=route,permit=permitIdOf(i.url),live=el('div',{className:'permit-live'});live.hidden=true;li.append(live);
      book.classList.add('permit-book');
      liveMonth(api,permit,entryDate.slice(0,7)).then(r=>{const days=r?.entrances?.[i.entrance]?.days;if(!days||!live.isConnected||route.entryDate!==entryDate||route.updatedAt!==updatedAt)return;
        const v=days[entryDate],week=weekAround(entryDate,today),parts=[];
        if(week.filter(d=>days[d]).length>1){const strip=el('div',{className:'permit-week',role:'group'});strip.setAttribute('aria-label','Availability by day');
          for(const date of week){const d=days[date],mark=dayState(d),b=el('button',{type:'button',disabled:!onChange||(mark==='full'&&date!==entryDate),onclick:()=>onChange('entryDate',date)},
              el('small',{textContent:civil(date,{weekday:'narrow'})}),el('b',{textContent:String(Number(date.slice(8)))}));
            if(mark)b.dataset.mark=mark;b.setAttribute('aria-pressed',String(date===entryDate));
            b.setAttribute('aria-label',civil(date,{weekday:'long',month:'long',day:'numeric'})+(d?', '+dayText(d):''));strip.append(b);}
          parts.push(strip);}
        if(v&&i.need!=='needed'){li.classList.replace('check','needed');li.querySelector('.permit-need').textContent='Permit needed';
          li.querySelector('.permit-pick')?.replaceChildren('Choose ',el('b',{textContent:'“'+i.trail+'”'}),' for '+day+'.');}
        if(v?.nr)parts.push(el('p',{className:'permit-count is-nr'},'Not yet released for '+day+(v.release?' · opens '+releaseText(v.release):'')));
        else if(v){const full=v.remaining<=0,at=new Date(r.checkedAt),sameDay=at.toDateString()===new Date().toDateString();
          const bell=el('span',{className:'permit-bell',role:'img',hidden:true,innerHTML:BELL});bell.setAttribute('aria-label','Watching for an opening');
          if(watchSaved&&v.remaining===0)syncFullWatch(api,route,permit,i.entrance,r.checkedAt)?.then(on=>{bell.hidden=!on;});
          parts.push(el('p',{className:'permit-count'+(full?' is-full':'')},full?'Full for '+day:v.remaining+' of '+v.total+' left for '+day,bell,
            el('small',{textContent:'checked '+at.toLocaleString([],sameDay?{hour:'numeric',minute:'2-digit'}:{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})})));
          book.classList.toggle('quiet',full);
          if(full&&onChange){const alts=el('div',{className:'permit-alts'}),near=nearestOpen(days,entryDate,today);
            if(near)alts.append(button(civil(near.date,short)+' · '+near.remaining+' left',()=>onChange('entryDate',near.date)));
            for(const c of roomNearby(state.choices,r.entrances,i.entrance,entryDate,permit))alts.append(button(c.name+' · '+c.remaining+' left',()=>onChange('permitEntry',c.id)));
            if(alts.childElementCount)parts.push(alts);}}
        if(parts.length){live.replaceChildren(...parts);live.hidden=false;}});}
    // No entry date yet: the entrance's next days with spots left, each a tap to make it the entry date.
    else if(api&&onChange&&counted(i)){const permit=permitIdOf(i.url),live=el('div',{className:'permit-live'});live.hidden=true;li.append(live);
      book?.classList.add('permit-book');
      openDates(api,permit,i.entrance,today,3).then(list=>{if(!list.length||!live.isConnected||route.entryDate)return;
        const alts=el('div',{className:'permit-alts'});
        for(const d of list)alts.append(button(civil(d.date,short)+' · '+d.remaining+' left',()=>onChange('entryDate',d.date)));
        live.replaceChildren(el('p',{className:'permit-count'},'Next open dates'),alts);live.hidden=false;});}
    if(book)li.append(book);
    for(const r of i.reasons)if(r.info&&r.info!==i.url)li.append(link(r.info,'About '+r.title+' ↗'));
    if(i.calendar)li.append(calendar(i,route.entryDate));
    if(!route.sharedBy&&!route.grantId&&api&&i.need==='needed')li.append(route.id&&route.updatedAt?privateNote(api,route.id,i):el('small',{textContent:'Save this route to track private permit progress.'}));
    list.append(li);}
  body.append(list);if(!state.loading&&!state.failed)body.append(el('small',{className:'permits-note',textContent:'Check current rules with the managing agency before you go.'}));
  return el('details',{className:'permits'+(needed?' has-needed':''),open:!!open},summary,body);
}
