// The planner's own date and time picker, in the app's look (the phone's built-in one is a blue system sheet).
// openCalendar({value,title,onDone,onClear}): value is a local 'YYYY-MM-DDTHH:MM' (or ''); onDone gets the same form.
// dateOnly: no time; value and onDone use 'YYYY-MM-DD'. marks(year,month0) → a promise of {'YYYY-MM-DD':'open'|'few'|'full'}
// or {state,text} (live permit availability), shown as a dot under each day from today on, with a small key; the
// chosen day's text ("3 of 8 left") is shown above the note. fromToday: earlier days are greyed (still choosable).
// Past days (fromToday) cannot be chosen. A full day is not chosen by a tap either: it shows "Full" and, given
// fullAction {label,run(date)}, a button for it (watching for an opening).
// jumpTo: a promise of 'YYYY-MM': the month to show once it is known, unless a month was already chosen by hand.
// Every calendar uses the tile look (rounded day tiles); availability fills them by state.
import {localMinute} from './schedule.js';

const pad=n=>String(n).padStart(2,'0');
// Use UTC only as a civil calendar: a wall time in the route's zone may be a skipped hour on the phone.
export function calendarStart(value,dateOnly,zone,now=new Date()){
  const given=value&&new Date(value+(dateOnly?'T00:00':'')+'Z');
  if(given&&Number.isFinite(+given))return given;
  const rounded=new Date(+now+((15-now.getUTCMinutes()%15)%15)*60000);
  return new Date(localMinute(dateOnly?now:rounded,zone)+'Z');
}
export function openCalendar({value='',title='Date and time',onDone,onClear,dateOnly=false,zone=dateOnly?'America/Los_Angeles':Intl.DateTimeFormat().resolvedOptions().timeZone,marks,note='',fromToday=false,jumpTo=null,fullAction=null}){
  document.querySelector('dialog.calendar-dialog')?.close();
  const now=new Date(),start=calendarStart(value,dateOnly,zone,now);
  let day=start.toISOString().slice(0,10),shown=new Date(day.slice(0,7)+'-01T00:00Z');
  const d=document.createElement('dialog');d.className='calendar-dialog marked';d.setAttribute('aria-label',title);
  d.innerHTML=`<div class="cal-head"><b class="cal-month" aria-live="polite"></b><button type="button" class="cal-nav" data-step="-1" aria-label="Previous month"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg></button><button type="button" class="cal-nav" data-step="1" aria-label="Next month"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg></button></div>
    <div class="cal-days" aria-hidden="true"></div><div class="cal-grid" role="group" aria-label="Choose a date"></div>
    ${marks?'<p class="cal-key" hidden><span data-mark="open">Open</span><span data-mark="few">A few left</span><span data-mark="full">Full</span><span data-mark="nr">Not yet released<button type="button" class="cal-info" aria-expanded="false" aria-label="Why not yet released"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M12 11v6"/><circle cx="12" cy="7.5" r=".6" fill="currentColor"/></svg></button></span><small class="cal-info-text" hidden>Recreation.gov hasn’t opened these dates yet. Most open six months ahead and some two weeks ahead, at 7 AM Pacific. Tap a day to see when it opens.</small><b class="cal-pick" hidden></b><small class="cal-note"></small></p>':''}
    ${dateOnly?'':'<label class="cal-time">Time<input type="time" required step="60"></label>'}
    <div class="cal-actions">${onClear?'<button type="button" class="cal-clear">Clear</button>':''}<button type="button" class="primary cal-done">Done</button></div>`;
  const $=s=>d.querySelector(s),info=d.querySelector('.cal-info');if(info)info.onclick=()=>{const t=d.querySelector('.cal-info-text'),open=t.hidden;t.hidden=!open;info.setAttribute('aria-expanded',String(open));};
  const time=$('.cal-time input');if(time)time.value=`${pad(start.getUTCHours())}:${pad(start.getUTCMinutes())}`;if(note&&$('.cal-note'))$('.cal-note').textContent=note;
  const names=[...Array(7)].map((_,i)=>new Date(2024,8,1+i).toLocaleDateString([],{weekday:'narrow'}));// 1 Sep 2024 was a Sunday
  $('.cal-days').replaceChildren(...names.map(n=>Object.assign(document.createElement('span'),{textContent:n})));
  const today=localMinute(now,zone).slice(0,10);
  let texts={},moved=false;
  const say=()=>{const pick=$('.cal-pick');if(!pick)return;pick.hidden=!texts[day];
    pick.textContent=texts[day]?new Date(day).toLocaleDateString([],{weekday:'short',month:'short',day:'numeric',timeZone:'UTC'})+' · '+texts[day]:'';};
  // A full day: its date and "Full", and the action for it, in place of the chosen day's line.
  function showFull(date,noWatch=false){const pick=$('.cal-pick');if(!pick)return;pick.hidden=false;
    pick.replaceChildren(new Date(date).toLocaleDateString([],{weekday:'short',month:'short',day:'numeric',timeZone:'UTC'})+' · Full');
    if(fullAction&&!noWatch){const a=document.createElement('button');a.type='button';a.className='cal-full-action';a.textContent=fullAction.label;
      a.onclick=()=>{d.close();fullAction.run(date);};pick.append(a);}}
  function paint(){
    $('.cal-month').textContent=shown.toLocaleDateString([],{month:'long',year:'numeric',timeZone:'UTC'});
    const grid=$('.cal-grid'),first=shown.getUTCDay(),year=shown.getUTCFullYear(),month=shown.getUTCMonth(),count=new Date(Date.UTC(year,month+1,0)).getUTCDate(),cells=[];
    for(let i=0;i<first;i++)cells.push(document.createElement('span'));
    for(let n=1;n<=count;n++){const date=new Date(Date.UTC(year,month,n)),key=date.toISOString().slice(0,10),b=document.createElement('button');b.type='button';b.textContent=n;
      b.setAttribute('aria-label',date.toLocaleDateString([],{weekday:'long',month:'long',day:'numeric',year:'numeric',timeZone:'UTC'}));
      b.setAttribute('aria-pressed',String(key===day));if(key===today){b.classList.add('today');b.setAttribute('aria-current','date');}
      if(fromToday&&key<today){b.classList.add('past');b.disabled=key!==day;}
      b.onclick=()=>{if(b.getAttribute('aria-disabled')==='true'){showFull(key,b.dataset.nowatch==='1');return;}grid.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed','false');day=key;b.setAttribute('aria-pressed','true');say();};cells.push(b);}
    grid.replaceChildren(...cells);
    // While a month's availability loads, the days from today on carry a faint pulsing dot; the key appears with the first real one.
    if(marks){const at=shown,key=$('.cal-key'),done=()=>{if(at===shown)grid.classList.remove('loading');};key.hidden=true;grid.classList.add('loading');
      const noteEl=$('.cal-note');if(noteEl)noteEl.textContent=note;key.classList.remove('empty');
      marks(year,month).then(m=>{if(at!==shown)return;done();if(!m)return;
        // A month's own note (why it has no counts) replaces the general one; the key shows for it even without marks.
        if(m.note&&noteEl){noteEl.textContent=m.note;key.hidden=false;}
        for(const b of grid.querySelectorAll('button')){const date=at.toISOString().slice(0,8)+pad(Number(b.textContent)),v=m[date],mark=typeof v==='string'?v:v?.state;
          const label={full:'Full',few:'A few left',open:'Open',nr:'Not yet released'}[mark];if(!label||date<today)continue;
          if(v?.text)texts[date]=v.text;
          b.dataset.mark=mark;if(mark==='full'&&date!==day){b.setAttribute('aria-disabled','true');if(v?.watch===false)b.dataset.nowatch='1';}b.setAttribute('aria-label',b.getAttribute('aria-label')+', '+(v?.text||label));key.hidden=false;}
        say();}).catch(done);}
  }
  d.querySelectorAll('.cal-nav').forEach(b=>b.onclick=()=>{const next=new Date(shown);next.setUTCMonth(next.getUTCMonth()+Number(b.dataset.step));
    if(next.getUTCFullYear()<1000||next.getUTCFullYear()>9999)return;moved=true;shown=next;paint();});
  jumpTo?.then(m=>{if(!m||moved||!d.isConnected||!/^\d{4}-\d{2}$/.test(m)||m===shown.toISOString().slice(0,7))return;shown=new Date(m+'-01T00:00Z');paint();}).catch(()=>{});
  $('.cal-done').onclick=()=>{if(time&&!time.value){time.reportValidity();return;}d.close();onDone(dateOnly?day:day+'T'+time.value.slice(0,5));};
  if(onClear)$('.cal-clear').onclick=()=>{d.close();onClear();};
  d.addEventListener('close',()=>d.remove());
  d.addEventListener('click',e=>{if(e.target===d)d.close();});// a tap outside the card closes it unchanged
  paint();document.body.append(d);d.showModal();$('.cal-grid [aria-pressed=true]')?.focus();
}
