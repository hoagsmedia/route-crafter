import {formatDistance,formatElevation,formatTemperature,units} from './units.js';
import {serverDown} from './offline-forecast.js';

const el=(tag,text,cls)=>{
  const n=document.createElement(tag);
  if(text!=null)n.textContent=text;
  if(cls)n.className=cls;
  return n;
};
const button=(text,action,cls)=>{
  const b=el('button',text,cls);b.type='button';b.onclick=action;return b;
};
const apart=p=>formatDistance(p.distanceKm*1000);
const months=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const nearestTrailhead=trails=>trails.reduce((nearest,t)=>!nearest||t.distanceKm<nearest.distanceKm?t:nearest,null);
const scope=wide=>wide?'Facility-wide':'Nearby entries';
const reservations='People on permit reservations. Active counts use average booked nights per reservation.';
const symbol=glyph=>{const n=el('span',glyph);n.setAttribute('aria-hidden','true');return n;};
const ready=box=>box.dispatchEvent(new Event('forecast-ready',{bubbles:true}));

// Water points come from OpenStreetMap and nobody checks them: say so wherever one is shown.
const WATER=new Set(['drinking_water','water_point','spring']);
export const waterWarning=kind=>WATER.has(kind)?{short:'May be dry · treat before drinking',
  full:'Mapped water from OpenStreetMap, not checked. It may be dry or unsafe: carry enough water and treat it before drinking.'}:null;
export function poiMenu({poi,api,signal,weather,actions,open}){
  const box=el('div',null,'poi-summary'),bar=actions||el('div',null,'pm-row');
  const lines=el('div',null,'poi-summary'),skeleton=el('div',null,'poi-skeleton');
  skeleton.setAttribute('aria-label','Loading point of interest');
  let data=null,forecast;
  const details=button('Details',()=>open(data,forecast),'text-button');
  details.disabled=true;bar.prepend(details);
  lines.append(skeleton);box.append(lines,bar);
  const timer=setTimeout(async()=>{
    let conditions={};
    forecast=weather(poi,signal).catch(()=>({})).then(value=>{conditions=value;return value;});
    const paint=()=>{
      if(signal.aborted||!box.isConnected)return;
      const rows=[];
      const line=(glyph,value,label)=>{
        if(!value)return;
        const n=el('div',null,'poi-line');n.append(symbol(glyph),el('span',value));n.title=label||value;rows.push(n);
      };
      const elevation=conditions.elevation??poi.elevation,temp=conditions.periods?.[0]?.temperatureF,busy=data?.busy;
      const meta=[poi.kind?.replaceAll('_',' '),Number.isFinite(elevation)&&formatElevation(elevation),
        Number.isFinite(temp)&&formatTemperature(temp),busy&&scope(busy.facilityWide)+' · '+busy.level].filter(Boolean).join(' · ');
      line('⌖',meta,busy?meta+' · '+reservations:meta);
      const warn=waterWarning(poi.kind);if(warn)line('⚠',warn.short,warn.full);
      line('▤',data?.permits.summary);
      const first=nearestTrailhead(data?.trailheads||[]);
      if(first)line('⚑',first.name+' · '+apart(first),'Nearest trailhead · '+first.name+' · '+apart(first));
      lines.replaceChildren(...rows);lines.hidden=!rows.length;details.disabled=false;
    };
    if(!serverDown())try{
      const {lat,lng,name,kind}=poi;
      data=await api('poi?'+new URLSearchParams({lat,lng,name,kind}),'GET',undefined,{signal});
    }catch{/* The local POI and any saved weather still have a detail page. */}
    paint();
    await forecast;
    if(!signal.aborted&&box.isConnected){paint();ready(box);}
  },140);
  signal.addEventListener('abort',()=>clearTimeout(timer),{once:true});
  return box;
}

export function markPoi(poi,trailheads,flat,Marker,terrain,selected){
  const markers=[poi,...trailheads].map((p,i)=>({lat:p.lat,lng:p.lng,key:p.name+'-'+i,active:()=>i===0||selected?.()===p,make:()=>{
    const pin=el('span',null,'checkpoint-marker');pin.append(el('span',i?String(i):'◆'));
    pin.title=p.name;pin.setAttribute('aria-label',p.name);return pin;
  }}));
  const flatPins=markers.map(m=>new Marker({element:m.make()}).setLngLat([m.lng,m.lat]).addTo(flat));
  terrain.setOverlay('poi',{markers});
  return ()=>{flatPins.forEach(m=>m.remove());terrain.setOverlay('poi',null);};
}

function fact(label,value){
  if(value==null||value==='')return null;
  const row=el('div',null,'waypoint-fact');row.append(el('span',label),el('b',value));return row;
}
function section(title,rows,hint){
  const content=rows.filter(Boolean);
  if(!content.length)return null;
  const s=el('section'),heading=el('h3',title,'group-title');
  if(hint){heading.title=hint;heading.setAttribute('aria-label',title+'. '+hint);}
  s.append(heading,...content);return s;
}
const number=n=>Number.isFinite(n)?n.toLocaleString():null;
const shortDate=date=>date&&new Date(date.slice(0,10)+'T12:00:00Z').toLocaleDateString(undefined,{timeZone:'UTC'});
// Line icons, the same family as a route's details (shell.js): constant markup, never data.
const ICONS={edit:'<path d="M15 4.5a2.1 2.1 0 0 1 3 3L8 17.5 4 19l1.5-4z"/><path d="M13.5 6l3 3"/>',bookmark:'<path d="M7 4h10v16l-5-4-5 4z"/>',
  plan:'<circle cx="6" cy="18" r="2"/><path d="M8 18h5a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h4"/><path d="M16 3.5v5l4-2.5z" fill="currentColor"/>',
  directions:'<path d="M12 2.8 21.2 12 12 21.2 2.8 12z"/><path d="M9.5 14v-2.5h5M12.5 9.5l2 2-2 2"/>',
  distance:'<path d="M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4"/>',peak:'<path d="m3 19 6.5-11 4 6.5 2.5-3.5L21 19z"/>',
  temp:'<path d="M10 14.5V5a2 2 0 1 1 4 0v9.5a4 4 0 1 1-4 0z"/><path d="M12 9v7"/>'};
// A span holding the icon (markup from ICONS only).
const svg=(name,size=20)=>{const n=el('span',null,'ico-wrap');n.innerHTML=`<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;return n;};
function action(icon,label,fn){
  const b=button(null,fn,'round-action'),ring=el('span',null,'ring');ring.append(svg(icon));
  b.append(ring,el('span',label,'label'));return b;
}
// The figures that matter at a glance, as the route details show them: a tile each, left out when there's no value.
function statTiles(target,poi,conditions){
  const elevation=conditions.elevation??poi.elevation,now=conditions.periods?.[0]?.temperatureF,tiles=[];
  const tile=(label,icon,value)=>{if(!value)return;const t=el('div',null,'tile'),v=el('strong');v.append(svg(icon),el('span',value));t.append(el('span',label),v);tiles.push(t);};
  tile('Length','distance',Number.isFinite(poi.km)&&poi.km>0?formatDistance(poi.km*1000):'');
  tile('Elevation','peak',Number.isFinite(elevation)?formatElevation(elevation):conditions.done?'':'…');
  tile('Now','temp',Number.isFinite(now)?formatTemperature(now):conditions.done?'':'…');
  target.replaceChildren(...tiles);target.hidden=!tiles.length;
}

function renderConditions(target,poi,conditions){
  // A searched trail: its length (all its pieces, from the trail service) before where it is.
  // Length and height are in the tiles above.
  const place=section('Location',[fact('Coordinates',poi.lat.toFixed(5)+', '+poi.lng.toFixed(5))]);
  const periods=conditions.periods||[],weatherRows=[];
  for(const v of periods){
    if(!Number.isFinite(v.temperatureF)||!v.time)continue;
    const when=new Date(v.time).toLocaleString(undefined,{timeZone:v.timezone,weekday:'short',hour:'numeric',minute:'2-digit'});
    const values=[formatTemperature(v.temperatureF)];
    if(Number.isFinite(v.windMph))values.push(Math.round(v.windMph*(units()==='metric'?1.609344:1))+(units()==='metric'?' km/h':' mph')+' wind');
    if(Number.isFinite(v.precipitationProbability))values.push(v.precipitationProbability+'% precip');
    weatherRows.push(fact(when,values.join(' · ')));
  }
  target.replaceChildren(...[place,section('Weather',weatherRows)].filter(Boolean));
}

export function renderPoi({body,poi,data,conditions={},bookmark,directions,center,plan,edit}){
  const trails=data?.trailheads||[],actions=el('div',null,'detail-actions');
  const planFrom=t=>async e=>{const b=e.currentTarget;b.disabled=true;try{await plan(t,poi);}finally{b.disabled=false;}};
  // A searched trail: Edit makes your own copy of it in the editor.
  if(edit)actions.append(action('edit','Edit',edit));
  if(trails.length){
    const nearest=nearestTrailhead(trails),b=action('plan','Plan route',planFrom(nearest));b.title='From '+nearest.name;actions.append(b);
  }
  actions.append(action('bookmark','Bookmark',bookmark),action('directions','Directions',directions));

  const locationAndWeather=el('div'),tiles=el('div',null,'stat-tiles poi-tiles');
  const updateConditions=value=>{statTiles(tiles,poi,value);renderConditions(locationAndWeather,poi,value);};
  updateConditions(conditions);
  const busy=data?.busy,usage=busy&&section('Permit reservations · '+scope(busy.facilityWide),[
    fact('◉ Demand',busy.level),fact('♙ Permit holders',number(busy.onTrailEstimate)),fact('↗ Start today',number(busy.startingToday)),
    fact('▦ Next 7 days',number(busy.next7Days)),fact('◷ Updated',shortDate(busy.asOf))],reservations);
  const times=data?.popularTimes,monthTiles=el('div',null,'stat-tiles');
  for(const [i,v] of (times?.months||[]).entries()){
    if(!Number.isFinite(v))continue;
    const tile=el('div',null,'tile');tile.append(el('span',months[i]),el('strong',number(v)));monthTiles.append(tile);
  }
  const popular=times&&section('Popular times · '+scope(times.facilityWide),[
    fact('▦ Busiest day',times.busiestWeekday),monthTiles.childElementCount?monthTiles:null],'People by entry month over the past 365 days.');
  const permit=data?.permits,permitRows=[fact('▤ Permit',permit?.summary)];
  for(const area of permit?.wilderness||[])permitRows.push(fact('△ Wilderness',area));
  for(const e of permit?.entrances||[]){
    const card=el('div',null,'permit');
    const locate=button(e.name+' · '+apart(e),()=>center(e),'text-button');
    locate.title='Center map on '+e.name;
    card.append(el('b','Permit entry'),locate);
    if(e.popularity!=null)card.append(fact('♙ Past year',number(e.popularity)));
    for(const c of e.conditions){
      if(!c.name||!c.value)continue;
      const long=c.value.length>60||/[.!?]\s/.test(c.value),row=fact(c.name,long?'ⓘ':c.value);
      if(long){row.title=c.value;row.setAttribute('aria-label',c.name+' · '+c.value);}
      card.append(row);
    }
    if(e.url&&e.facilityName){
      const link=el('a',e.facilityName,'permit-link');link.href=e.url;link.target='_blank';link.rel='noopener noreferrer';card.append(link);
    }
    permitRows.push(card);
  }
  const starts=trails.map((t,i)=>{
    const row=el('div',null,'list-row'),name=button(null,()=>center(t),'row-text');
    name.title='Center map on '+t.name;
    const meta=el('small',apart(t)+(t.popularity!=null?' · '+number(t.popularity)+' permit holders':''));
    if(t.popularity!=null)meta.title='Recorded at this entry over the past 365 days';
    name.append(el('b',(i+1)+'. '+t.name),meta);
    const go=button('↝',planFrom(t),'waypoint-action');go.title='Plan route from '+t.name;go.setAttribute('aria-label',go.title);
    row.append(symbol('⚑'),name,go);return row;
  });
  const warn=waterWarning(poi.kind),note=warn&&el('p',warn.full,'poi-warning');
  body.replaceChildren(...[note,tiles,locationAndWeather,usage,popular,section('Permits',permitRows),
    section(data?.summit?'Trailheads near summit':'Nearby trailheads',starts,'Straight-line distance to the point of interest.'),actions].filter(Boolean));
  return updateConditions;
}
