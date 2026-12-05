import {localMinute,localInstants} from './schedule.js';
import {formatTemperature,formatElevation} from './units.js';
import {availability} from './control-state.js';
import {say} from './device.js';
import {savedWaypoints,unreachable,serverDown} from './offline-forecast.js';
import {openCalendar} from './date-picker.js';

const CALENDAR='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>';
// A time shown inline beside its label, with a calendar icon: a tap opens the planner's own date and time picker.
function timePicker(box,label,value,zone,reason,save,toast){
  const b=document.createElement('button');b.type='button';b.className='time-button';
  const shown=value&&zone?new Date(value).toLocaleString([],{timeZone:zone,weekday:'short',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}):'';
  b.innerHTML=CALENDAR;b.append(shown||'Set');b.classList.toggle('unset',!shown);b.setAttribute('aria-label',label+(shown?': '+shown:': not set'));
  box.replaceChildren(b);
  availability(b,reason||(!zone?'A route time zone is needed to set a time.':''));
  b.onclick=()=>{if(b.disabled)return;openCalendar({value:value&&zone?localMinute(value,zone):'',title:label,zone,
    onDone:local=>{const choices=localInstants(local,zone);
      if(choices.length)return save(choices.includes(value)?value:choices[0]);
      toast('That local time does not exist because the clocks change. Choose another time.');},
    onClear:value?()=>save(null):null});};
  if(!value||b.disabled)return;
  // A local time that happens twice (clocks going back) can be told apart.
  const choices=localInstants(localMinute(value,zone),zone);
  if(choices.length>1){
    const fold=document.createElement('select');fold.setAttribute('aria-label','Repeated local time');
    for(const at of choices)fold.add(new Option(new Date(at).toLocaleTimeString([],{timeZone:zone,hour:'numeric',minute:'2-digit',timeZoneName:'short'}),at));
    fold.value=choices.find(at=>Math.abs(Date.parse(at)-Date.parse(value))<60000);
    fold.onchange=()=>save(fold.value);box.append(fold);
  }
}

// Each paint replaces the pending rows. An old batch may warm the cache but can only update matching live rows.
export function waypointForecasts(api){
  const cache=new Map();let rows=new Map(),busy=false,timer;
  function paint({chip,suffix},value){
    chip.textContent=(value?.missing?'No forecast offline':value?formatTemperature(value.temperatureF):'Weather unavailable')+' · '+suffix;
    // A saved forecast is just "Forecast": the connection banner says it is the one saved with an offline map.
    if(value&&!value.missing)chip.title=formatElevation(value.elevationMeters)+' · '+(value.source==='historical_monthly_avg'?'Monthly average':value.saved?'Forecast':'Live forecast');
  }
  async function flush(){
    if(busy)return;
    for(const [key,hit] of cache)if(hit.until<=Date.now())cache.delete(key);
    const batch=[...rows].filter(([key])=>!cache.has(key)).slice(0,16);
    if(!batch.length){
      clearTimeout(timer);
      let until=Infinity;
      for(const key of rows.keys())until=Math.min(until,cache.get(key).until);
      if(Number.isFinite(until))timer=setTimeout(flush,Math.max(1,until-Date.now()));
      return;
    }
    busy=true;
    let values=[];const points=batch.map(([,r])=>r[0].point);
    try{if(serverDown())throw new TypeError('offline');values=(await api('elevation-weather','POST',{points})).forecasts;}
    catch(e){if(unreachable(e))values=await savedWaypoints(points).catch(()=>[]);}
    for(const [i,[key]] of batch.entries()){
      // Saved (offline) values are asked of the server again in a minute, like failures.
      const value=values[i]??null;cache.set(key,{value,until:Date.now()+(value&&!value.saved&&!value.missing?45:1)*60000});
      for(const row of rows.get(key)||[])paint(row,value);
    }
    busy=false;flush();
  }
  return items=>{
    clearTimeout(timer);rows=new Map();
    for(const row of items){
      const key=JSON.stringify(row.point);
      if(!rows.has(key))rows.set(key,[]);
      rows.get(key).push(row);
      if(cache.has(key))paint(row,cache.get(key).value);
      else row.chip.textContent='… · '+row.suffix;
    }
    for(const key of cache.keys()){if(cache.size<=1200)break;if(!rows.has(key))cache.delete(key);}
    timer=setTimeout(flush,180);
  };
}

// Waypoint time sections left open, by waypoint (kept while the list is redrawn).
export function drawSchedule({route,schedule,editable,visible,routingBusy,change,rename,remove,forecasts,toast}){
  const {zone}=schedule,$=id=>document.getElementById(id);
  $('schedule-zone').textContent=zone||'';
  const permission='Only the route owner or an editor can change this.';
  const lockReason=route.sharedBy&&!route.canEdit&&!route.canSuggest?permission:routingBusy?'Wait for the route calculation to finish.':!editable?'Open the planner to edit the schedule.':'';
  timePicker($('start-picker'),'Hike start',route.startTime,zone,route.canSuggest?permission:lockReason,t=>change(route,'startTime',t),toast);
  const list=$('checkpoints'),rows=[];
  // A redraw (a collaborator's edit, a route calculation) must not drop a waypoint time being chosen: it is put back.
  list.replaceChildren();
  const clock=new Intl.DateTimeFormat([],{timeZone:zone||'UTC',hour:'numeric',minute:'2-digit',timeZoneName:'short'});
  if(!route.checkpoints.length)list.innerHTML=`<p class="helper empty-note">${say('None yet. Long-press the map to add one.')}</p>`;
  for(const [i,p] of route.checkpoints.entries()){
    const row=document.createElement('div');row.className='checkpoint-row';
    const number=document.createElement('span');number.textContent=String(i+1).padStart(2,'0');
    const name=document.createElement('input');name.value=p.name;name.maxLength=120;name.setAttribute('aria-label',`Waypoint ${i+1} name`);
    availability(name,lockReason);name.oninput=()=>rename(p,name.value||`Waypoint ${i+1}`);
    const del=document.createElement('button');del.textContent='×';del.setAttribute('aria-label',`Remove waypoint ${i+1}`);availability(del,lockReason);del.onclick=()=>remove(i);
    // The target time sits beside its label, with a calendar icon (a tap opens the date and time picker).
    const more=document.createElement('div'),picker=document.createElement('div'),label=document.createElement('span');more.className='time-row';
    label.className='time-label';label.textContent='Target time';picker.className='waypoint-picker';more.append(label,picker);
    timePicker(picker,'Target time for '+p.name,p.targetTime,zone,lockReason,t=>change(p,'targetTime',t),toast);
    const chip=document.createElement('small'),note=document.createElement('small');
    note.textContent='Target precedes the previous stop.';
    chip.className='waypoint-weather'+(p.targetTime?'':' estimated');
    row.append(number,name,del,chip,more,note);list.append(row);
    rows.push({chip,note,p});
  }
  // A late elevation profile updates estimates without interrupting an open native date picker.
  function update({waypoints}){
    forecasts(rows.flatMap(({chip,note,p},i)=>{
      const stop=waypoints[i];note.hidden=!stop?.conflict;
      const suffix=stop?(p.targetTime?'':stop.approximate?'≈ ':'Est. ')+clock.format(new Date(stop.time)):'Now';
      return visible?[{chip,suffix,point:{lat:p.lat,lng:p.lng,time:stop?.time}}]:[];
    }));
  }
  update(schedule);return update;
}
