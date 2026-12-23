import {listDate} from './content-list.js';
import {renderPoi} from './poi-info.js';
import {renderWhatsNew} from './whats-new.js';
import {routeLines,routeStyle,routeTheme} from './route-display.js';
import {say,sayPage} from './device.js';
import {crossingsOf,crossingsOfSegments,underPaths,drawUnder,deckPaths,throughPassages,coverBridges,coveredUnder} from '/crossings.js';
import {availability,closeMapPopovers,installThemeChoices,installToolRoller,onNextFrame} from './control-state.js';
import {packStatus,packAction,packOutcome,downloadPack,listPacks,routeDownloads,runRouteDownload,PACK_LAYERS,packTiles,estimateBytes,MAX_TILES} from '/packs.js';
import {deepLinkFit,offlineDatabase} from '/account.js';
import {savedForecast,unreachable,serverDown} from '/offline-forecast.js';
import {elevationAt} from '/dem.js';
import {deviceMenu,deviceSettings,PHONE} from '/devices.js';
import {ask,askDelete} from '/ask.js';
import {exportKML} from './interchange.js';
import {permitsAccordion,permitPoints,permitQuery,tripOf} from '/permits.js';
// Map-first shell: full-screen map, floating controls, one bottom sheet, bottom tab bar.
// app.js owns route state; this module only arranges and drives the existing panels.
import {distance,decimate,walkedSegments,trackSegments,trackDistance,recordedProfile,pausedMs,activityStats,laneRuns,smoothTrack,watchTwin,withTwinTrack} from '/geo.js';
import {geometryKey,routeIndex,sameRoute,matchRoute,returnLegIndex,nativeRouteId} from '/nav.js';
import {trimActivity,trimRange} from '/trim.js';
import {playbackTimeline,positionAt,playable,SPEEDS,clock} from '/playback.js';
import {installKeys} from '/keys.js';
import {tipsOn,setTips} from '/tips.js';
import {describeTrack} from '/routing.js';
import {forgottenResumes,gpsBlips,assumedLines} from '/bridge.js';
import {waterName,waterSources,waterSymbol,gaugeReading,longestDryStretch} from '/water.js';
import {composeName,hasAutomaticName,destinationOf,pathLength,routeShape,routingFromTrail,flatten,unshare} from '/route-edit.js';
// A computer (wide screen, mouse or trackpad): no hike recording there, unless one from this browser awaits recovery.
const noRecording=()=>matchMedia('(min-width:700px) and (hover:hover) and (pointer:fine)').matches&&!document.body.matches('.recording,.pending-recording');
import {units,unitsChoice,setUnits,formatTemperature,formatDistance,formatLength,formatElevation,elevationValue,elevationUnit} from '/units.js';
import {suggestRows,rankSuggestions,tileSuggestions,iconSVG as suggestIcon,ICONS as SUGGEST_ICONS,CATEGORIES as SUGGEST_LABELS,ZOOM as SUGGEST_ZOOM,metres as suggestMetres,parseCoordinates,isLakeQuery,nearestFirst} from '/search-suggest.js';

const $=id=>document.getElementById(id);
const actionIcon=path=>`<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
const el=(tag,props={},...children)=>{const node=Object.assign(document.createElement(tag),props);node.append(...children.filter(c=>c!=null));return node;};

const weatherPaths={
  moon:'<path d="M20.5 14.5A9 9 0 0 1 9.5 3.5a9 9 0 1 0 11 11Z"/>',
  sun:'<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>',
  cloud:'<path d="M6 18a4.5 4.5 0 1 1 .8-8.9A6 6 0 0 1 18 9a4.5 4.5 0 1 1 .2 9Z"/>',
  partly:'<path d="M3 10a4 4 0 0 1 7.7-2M5 3l1 2M1 7l2 1m8-6-1 2"/><path d="M7 19a4 4 0 1 1 1-7.9 5.5 5.5 0 0 1 10.6-.4 4.2 4.2 0 0 1-.1 8.3Z"/>',
  rain:'<path d="M6 14a4 4 0 1 1 .8-7.9A5.3 5.3 0 0 1 17 7a3.5 3.5 0 1 1 1 7ZM8 17l-1 3m6-3-1 3m6-3-1 3"/>',
  wind:'<path d="M2 8h12a3 3 0 1 0-3-3M3 12h16a2.5 2.5 0 1 0-2-4M5 16h8a3 3 0 1 1-3 3"/>',
  trend:'<path d="m3 17 6-6 4 3 8-9m-6 0h6v6"/>'
};
const weatherIcon=name=>actionIcon(weatherPaths[name]);
async function pointElevation(api,p){
  if(serverDown())return elevationAt(p.lat,p.lng);
  try{return (await api('elevation-point?'+new URLSearchParams({lat:p.lat,lng:p.lng}))).elevation;}
  catch(e){if(unreachable(e))return elevationAt(p.lat,p.lng);throw e;}
}
async function pointWeather(api,p,elevationMeters,time){
  const query=new URLSearchParams({lat:p.lat,lng:p.lng,elevationMeters});
  if(time)query.set('time',time);
  if(!serverDown())try{return await api('elevation-weather?'+query);}catch(e){if(!unreachable(e))throw e;}
  return savedForecast({lat:p.lat,lng:p.lng,elevationMeters,time});
}
export async function poiForecast(api,poi,time){
  const elevation=poi.elevation??await pointElevation(api,poi).catch(()=>null);
  if(!Number.isFinite(elevation))return {};
  const weather=await pointWeather(api,poi,elevation,time).catch(()=>null);
  return {elevation,periods:weather?.periods||[]};
}
// collapsed (while editing a route): the weather folds to one line, the conditions icon and temperature, opened with a tap.
export function pointForecast(api,p,time,setStart,setLabel='Set as hike start time',{collapsed=false}={}){
  const box=el('section',{className:'point-forecast',ariaLabel:'Point forecast'}),
    coord=(n,a,b)=>Math.abs(n).toFixed(4)+'°'+(n<0?b:a),
    copyIcon='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
    coordText=el('span',{textContent:coord(p.lat,'N','S')+', '+coord(p.lng,'E','W')}),
    coords=el('button',{type:'button',className:'forecast-coords',title:'Copy coordinates',ariaLabel:'Copy coordinates '+coordText.textContent},coordText),
    height=el('span',{className:'forecast-elev',textContent:'Loading elevation…'}),details=el('div',{textContent:'Loading weather…',ariaLive:'polite'});
  coords.insertAdjacentHTML('beforeend',copyIcon);
  const locationText=coordText.textContent;
  coords.onclick=async()=>{try{await navigator.clipboard.writeText(p.lat.toFixed(5)+', '+p.lng.toFixed(5));coordText.textContent='Copied';
    setTimeout(()=>coordText.textContent=locationText,1200);}catch{const selection=getSelection();selection.selectAllChildren(coordText);}};
  // Two slim lines: the height, large (the thing you check at a glance), then the coordinates with a copy icon.
  const summary=collapsed?el('summary',{textContent:'Weather'}):null;
  box.append(el('div',{className:'forecast-location'},height,coords),collapsed?el('details',{className:'forecast-more'},summary,details):details);
  // A failed lookup (no signal, a busy provider) can be tried again without reopening the menu.
  const failed=text=>details.replaceChildren(text+' ',el('button',{type:'button',className:'text-button',textContent:'Retry',onclick:()=>{height.textContent='Loading elevation…';details.textContent='Loading weather…';load();}}));
  async function load(){
    let z;
    // With no server, the height comes from saved terrain tiles and the weather from the forecast saved with the map.
    try{z=await pointElevation(api,p);if(!Number.isFinite(z))throw Error();
      const ft=Math.round(z/0.3048).toLocaleString()+' ft',m=Math.round(z).toLocaleString()+' m';
      height.replaceChildren(el('strong',{textContent:units()==='metric'?m:ft}));
    }catch{if(box.isConnected){height.textContent='Elevation unavailable';failed('Weather needs the elevation.');}return;}
    if(!box.isConnected)return;
    try{
      const w=await pointWeather(api,p,z,time);
      if(!box.isConnected)return;
      if(!w?.periods?.length)return failed('No forecast saved offline for this time.');
      const metric=units()==='metric',temp=formatTemperature,
        strip=el('div',{className:'forecast-periods',role:'group',ariaLabel:'Forecast periods'}),when=el('small',{className:'forecast-when'}),
        conditions=el('div',{className:'forecast-conditions'}),tiles=el('div',{className:'forecast-tiles'});
      const tile=(icon,label,value,sub)=>{const t=el('div',{ariaLabel:label,title:label});t.innerHTML=weatherIcon(icon);t.append(el('b',{},value),el('small',{},sub));return t;};
      const select=i=>{const v=w.periods[i],opts={timeZone:v.timezone},at=new Date(v.time),chance=v.precipitationProbability;
        const historical=v.source==='historical_monthly_avg',source=historical?at.toLocaleString('en-US',{...opts,month:'short'})+' Avg':(v.saved?'':'Live ')+(v.source==='nws_forecast'?'NWS':'Open-Meteo');
        when.textContent=at.toLocaleString([],{...opts,month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'});
        const localHour=Number(at.toLocaleString('en-US',{...opts,hour:'numeric',hourCycle:'h23'}));
        conditions.innerHTML=weatherIcon(chance>=50?'rain':v.skyCover>=75?'cloud':localHour<6||localHour>=18?'moon':v.skyCover!=null&&v.skyCover<25?'sun':'partly');
        conditions.append(el('strong',{},temp(v.temperatureF)),el('span',{},'Feels like: ',el('b',{},temp(v.apparentF))));
        const speed=Number.isFinite(v.windMph)?Math.round(v.windMph*(metric?1.609344:1))+(metric?' km/h':' mph'):'—';
        const dir=Number.isFinite(v.windDirection)?['N','NE','E','SE','S','SW','W','NW'][Math.round(v.windDirection/45)%8]:'Wind';
        tiles.replaceChildren(tile('wind','Wind',speed,dir),tile('rain','Precipitation chance',Number.isFinite(chance)?Math.round(chance)+'%':'—','Precip'),
          tile('trend','Weather source',source,historical?'Monthly avg':'Forecast'));
        [...strip.children].forEach((b,j)=>b.setAttribute('aria-pressed',String(i===j)));
        if(summary){summary.innerHTML=conditions.querySelector('svg')?.outerHTML||'';summary.append(el('b',{},temp(v.temperatureF)));}
        if(start)start.onclick=()=>setStart(v.time);
      };
      const start=setStart?el('button',{type:'button',className:'text-button',textContent:setLabel}):null;
      for(const [i,v] of w.periods.entries())strip.append(el('button',{type:'button',onclick:()=>select(i)},
        el('small',{textContent:new Date(v.time).toLocaleTimeString([],{timeZone:v.timezone,hour:'numeric',minute:'2-digit'})}),el('b',{textContent:temp(v.temperatureF)})));
      details.replaceChildren(conditions,tiles,when,strip,...(start?[start]:[]));select(0);
    }catch{if(box.isConnected)failed('Weather unavailable.');}
  }
  load().finally(()=>box.dispatchEvent(new Event('forecast-ready',{bubbles:true})));
  return box;
}

// How a person may work on a route you shared with them: view it, edit it directly, or suggest changes you accept.
const LEVELS=[['view','<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="3" fill="currentColor"/></svg>',w=>`${w} can view and navigate it`],
  ['edit','<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>',w=>`${w} can change it directly (live, together)`],
  ['suggest','<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H9l-5 4V5z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M8 10h8M8 13h5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',w=>`${w} can suggest changes; you accept or decline each`]];
function levelPicker(current,who,pick){const box=el('span',{className:'share-levels',role:'radiogroup'});box.setAttribute('aria-label',`What ${who} can do`);
  for(const [level,icon,tip] of LEVELS){const b=el('button',{type:'button',className:'share-level-icon',title:tip(who)});b.innerHTML=icon;b.setAttribute('role','radio');b.setAttribute('aria-label',tip(who));b.setAttribute('aria-checked',String(level===current));
    b.onclick=async()=>{if(level===current)return;for(const x of box.children)x.disabled=true;try{await pick(level);}finally{for(const x of box.children)x.disabled=false;}};box.append(b);}
  return box;}
export function installShell(ctx){
  sayPage();// the page's static hints, in this device's words
  // Every ⋯ menu opens where it fits: never under the tab bar, the planner's dock or off the screen. It flips up or down
  // when it opens, measured against whatever bar covers the bottom (or top) of the screen at that moment.
  // A menu inside the scrolling panel is measured against the panel too (it would be cut off at its edge); on a phone,
  // when it fits neither way, the panel opens fully to make room.
  {const clipOf=menu=>{for(let n=menu.parentElement;n&&n!==document.body;n=n.parentElement){const o=getComputedStyle(n).overflowY;if(o!=='visible'&&o!=='')return n.getBoundingClientRect();}return null;};
    const fit=(menu,again=true)=>{menu.classList.remove('flip-up','flip-down');const r=menu.getBoundingClientRect();if(!r.height)return;
      const view=window.visualViewport?.height||innerHeight,bars=[...document.querySelectorAll('.tabbar,.plan-dock,.playback')].map(b=>b.getBoundingClientRect()).filter(b=>b.height&&b.top>view/2),clip=clipOf(menu);
      const floor=Math.min(view,clip?clip.bottom:view,...bars.map(b=>b.top))-8,ceiling=Math.max(8,clip?clip.top+4:8);
      const fits=()=>{const q=menu.getBoundingClientRect();return q.top>=ceiling&&q.bottom<=floor;};
      if(r.bottom>floor){menu.classList.add('flip-up');if(menu.getBoundingClientRect().top<ceiling)menu.classList.replace('flip-up','flip-down');}
      else if(r.top<ceiling)menu.classList.add('flip-down');
      if(!fits()&&again&&menu.closest('#sidebar')&&!desktop.matches&&$('sidebar').dataset.state!=='full'){
        setState('full');setTimeout(()=>{if(!menu.hidden)fit(menu,false);},380);}};
    new MutationObserver(list=>{for(const m of list)if(m.target.classList?.contains('more-menu')&&!m.target.hidden)fit(m.target);})
      .observe(document.body,{subtree:true,attributes:true,attributeFilter:['hidden']});}
  const {map,tools,toast}=ctx;
  const sheet=$('sidebar'),body=$('sheet-body'),title=$('panel-title');
  const desktop=matchMedia('(min-width: 700px)');
  // Where the map area starts beside the desktop side panel (its width follows the window).
  const panelRight=()=>{const r=$('sidebar').getBoundingClientRect();return Math.round(r.right+12);};
  let page=null,previous=null,state='closed',navigation=0,shownNavigation=0,switching=false,resizeTimer,closeShare=null,cancelFit=null;
  const currentDetail=(item,origin)=>navigation===origin&&shownNavigation===origin&&state!=='closed'&&page==='detail'&&detailItem?.item===item;
  let closePick=null,clearPoi=null;
  function navigateAway(){tools.selectBookmark(null);clearPoi?.();clearPoi=null;cancelFit?.();closeShare?.();closePick?.();return ++navigation;}

  // ---- Move workbench panels into the sheet pages (their ids and handlers are kept) ----
  const pane=name=>document.querySelector(`#tools-dialog [data-tool-pane="${name}"]`);
  const adopt=(node,target)=>{if(node&&target){node.hidden=false;target.append(node);}};
  adopt(pane('content'),document.querySelector('[data-content-pane="markups"]'));
  // Bookmarks: search and the list up front; import, export, folder sharing and folders folded into one section.
  {const content=document.querySelector('[data-content-pane="markups"] [data-tool-pane="content"]');
    if(content){const keep=[content.querySelector('.search-row'),$('content-items')],more=el('details',{className:'route-details content-more'},el('summary',{textContent:'Import, export & sharing'}));
      for(const n of [...content.children])if(!keep.includes(n))more.append(n);content.append(more);}
    document.addEventListener('click',e=>{if(!e.target.closest('.markup-menu,.markup-more'))document.querySelectorAll('.markup-menu').forEach(m=>{m.hidden=true;});});}
  adopt(pane('offline'),$('offline-pane'));
  document.querySelector('.toolbox-launch')?.remove();

  // ---- Sheet ----
  // Editing a route peeks as a compact strip (name, stats, icon actions) so nearly all of the map stays in view.
  // The start card sizes itself (⋯ opens more); the map's buttons sit just above whatever height it has.
  const measureCard=()=>{const on=page==='activities'&&state==='peek'&&!desktop.matches,visible=on?Math.max(0,innerHeight-sheet.getBoundingClientRect().top):0;
    if(on)document.body.style.setProperty('--sheet-visible',visible+'px');
    // With ⋯ open the card is tall: the map's lower buttons step aside instead of crowding the top ones.
    document.body.classList.toggle('card-tall',on&&visible>innerHeight*.45);};
  new ResizeObserver(measureCard).observe(sheet);sheet.addEventListener('transitionend',measureCard);// measured again once the card has settled
  let safeB=null;const planPeek=()=>{if(safeB===null){const probe=document.createElement('div');probe.style.cssText='position:fixed;bottom:0;height:0;padding-bottom:env(safe-area-inset-bottom);visibility:hidden';document.body.append(probe);safeB=probe.offsetHeight;probe.remove();}return 144+planChart+safeB;};
  // Collapsed, the planner also shows the elevation chart (2026-12-01): route and chart in view together. The pane
  // grows by the chart's height (--plan-chart, read by the stylesheet's --plan-peek).
  let planChart=0;{const box=$('plan-profile');if(box)new ResizeObserver(()=>{const h=box.hidden||desktop.matches?0:Math.ceil(box.getBoundingClientRect().height);if(h===planChart)return;planChart=h;document.body.style.setProperty('--plan-chart',h+'px');if(page==='plan'&&state==='peek'&&!drag)setState('peek');}).observe(box);}
  // A details page opens just tall enough to show the elevation chart above the pinned actions.
  let detailFit=0;
  // A details page collapsed is just its top row (grip and header): back, title, the shared chip, ×.
  const detailPeek=()=>Math.round(($('sheet-grip')?.offsetHeight||0)+(sheet.querySelector('.sheet-header')?.offsetHeight||56)+(planPeek()-144-planChart));
  const heights=()=>{const h=innerHeight;return {closed:0,tucked:76+(planPeek()-144-planChart),dock:76+(planPeek()-144-planChart),peek:page==='plan'?planPeek():page==='detail'?detailPeek():Math.min(190,h*.3),half:page==='detail'&&detailFit?Math.min(detailFit,h-64):Math.round(h*.58),full:h-64};};
  const fitDetail=()=>{if(desktop.matches||page!=='detail')return;
    const target=$('detail-body'),chart=$('detail-profile'),bar=target.querySelector('.detail-actions');
    let fit;
    // A place or searched trail opens to its figures (the tiles) above the pinned actions; scroll or drag for the rest.
    const tiles=detailItem?.activity==='poi'&&target.querySelector('.poi-tiles:not([hidden])');
    if(tiles&&bar){
      fit=Math.min(Math.round(innerHeight*.58),Math.round(tiles.getBoundingClientRect().bottom-sheet.getBoundingClientRect().top+body.scrollTop+12+bar.offsetHeight));
    }else if(detailItem?.activity==='poi'){
      fit=Math.min(Math.round(innerHeight*.58),detailPeek()+target.offsetHeight+10);
    }else{
      if(!chart||!bar||!chart.offsetHeight)return;
      fit=Math.round(chart.getBoundingClientRect().bottom-sheet.getBoundingClientRect().top+body.scrollTop+10+bar.offsetHeight);
    }
    if(Math.abs(fit-detailFit)>=2){detailFit=fit;document.body.style.setProperty('--detail-fit',fit+'px');}
    if(state==='half'&&!sheet.style.height)document.body.style.setProperty('--sheet-visible',heights().half+'px');};
  new ResizeObserver(()=>fitDetail()).observe($('detail-body'));
  function setState(next){
    if(desktop.matches&&next!=='closed')next='full';
    // Trimming on a phone the sheet is only the trim controls (style.css): it keeps its state, and closing it ends trim.
    const trimming=document.body.classList.contains('trimming');
    if(trimming&&next==='closed')endTrim();
    else if(trimming&&!desktop.matches)next=state;
    if(next==='closed')navigateAway();
    // 'dock' (the planner's action buttons alone) and 'tucked' (the edit button alone) are the phone planner's.
    if((next==='tucked'||next==='dock')&&(page!=='plan'||desktop.matches))next='peek';
    state=next;sheet.dataset.state=next;sheet.style.height='';sheet.style.transform='';
    document.body.dataset.sheet=next;window.dispatchEvent(new Event('sheetstate'));
    const visible=next==='closed'?0:desktop.matches?0:document.body.classList.contains('trimming')?sheet.offsetHeight:heights()[next];
    document.body.style.setProperty('--sheet-visible',visible+'px');if(page==='detail'&&next==='peek')document.body.style.setProperty('--detail-peek',visible+'px');
    sheet.setAttribute('aria-hidden',String(next==='closed'||next==='tucked'));sheet.inert=next==='tucked';// tucked: nothing in it can be reached
    clearTimeout(resizeTimer);resizeTimer=setTimeout(()=>map.invalidateSize(),260);
  }
  function show(name,{size='half',from}={}){
    if(name!=='detail')clearProfileDot();else $('detail-chip').hidden=true;
    queueMicrotask(()=>syncAwake());
    previous=name==='detail'?(page==='detail'?previous:from||page):name==='select'?'routes':null;
    shownNavigation=navigation;page=name;document.body.dataset.page=name;
    body.querySelectorAll('.sheet-page').forEach(p=>p.hidden=p.dataset.page!==name);
    $('sheet-back').hidden=name!=='detail'&&name!=='select'&&name!=='plan';
    document.querySelectorAll('.tabbar [data-tab]').forEach(b=>{const on=b.dataset.tab===(name==='detail'?previous:name==='select'?'routes':name);b.classList.toggle('active',on);b.setAttribute('aria-current',on?'page':'false');});
    body.scrollTop=0;
    if(['closed','peek','tucked','dock'].includes(state)||size==='full')setState(size);
    window.dispatchEvent(new CustomEvent('pagechange'));if(name==='detail')requestAnimationFrame(fitDetail);
  }
  // On a phone, going between a list and a route's page morphs the tab bar into that page's row of actions and back
  // (the browser animates one into the other: see view-transition-name in style.css).
  const stillMotion=matchMedia('(prefers-reduced-motion: reduce)'),barPages=['detail','routes','offline','settings'];
  // This phone's id for sending it routes: the iPhone app's own (plannerBoot.deviceId), else one kept by the planner.
  const DEVICE_KEY='route-crafter-device';
  function deviceId(){if(!/RouteCrafterApp\//.test(navigator.userAgent))return null;const own=window.plannerBoot?.deviceId;if(own&&/^[a-zA-Z0-9_-]{8,64}$/.test(own))return own;
    try{let id=localStorage.getItem(DEVICE_KEY);if(!id){id=crypto.randomUUID().replaceAll('-','');localStorage.setItem(DEVICE_KEY,id);}return id;}catch{return null;}}
  function open(name,opts={}){
    // In the iPhone app, Record opens the app's own Record screen: the start pane (a nearby route or a free hike, then
    // Start), or the hike already recording there or on the Watch. The browser's Record page is only for the browser.
    const app=/RouteCrafterApp\//.test(navigator.userAgent)&&window.webkit?.messageHandlers?.routecrafter;
    // Track on a route's page (opts.track): that route goes with it, chosen and ready to Start.
    if(app&&name==='activities'){const id=opts.track&&!document.body.classList.contains('recording')?nativeRouteId(ctx.recordingRoute()):null;try{app.postMessage({type:'tab',tab:'record',...(id?{routeId:id}:{})});}catch{}return;}
    const generation=navigateAway(),apply=()=>{if(generation===navigation)openNow(name,opts);};
    if(!desktop.matches&&document.startViewTransition&&!stillMotion.matches&&(page==='detail')!==(name==='detail')&&barPages.includes(name)&&barPages.includes(page)){
      document.documentElement.dataset.vt=name==='detail'?'in':'out';// the page slides in from the right, and back out to the left
      const t=document.startViewTransition(apply);t.finished.catch(()=>{}).finally(()=>{delete document.documentElement.dataset.vt;});t.ready.catch(()=>{});t.updateCallbackDone.catch(()=>{});return;}
    apply();}
  function openNow(name,opts={}){
    closePopovers();
    switching=true;try{ctx.switchTab(name);}finally{switching=false;}if(name==='routes')ctx.refresh({ifStale:true}).catch(e=>toast(e.message));
    title.textContent={select:'Select Content',plan:'Edit route',routes:'My Content',activities:'Record',offline:'Offline maps',settings:'Settings',detail:'Details'}[name];
    // Navigate on a phone is a floating start card, not a panel.
    show(name,name==='activities'&&!desktop.matches?{...opts,size:'peek'}:opts);
    opts.present?.();
    if(name==='activities'&&!desktop.matches&&state!=='peek')setState('peek');
    if(name==='activities')requestAnimationFrame(()=>requestAnimationFrame(measureCard));
    if(name==='activities')updateNav();
    if(name==='routes')loadShared();
    if(name==='settings'){loadGroupSettings();deviceSettings($('device-list'),{api:ctx.api,toast,ask,current:deviceId()});}
    if(name==='select')renderSelect(true);
  }
  $('tips-toggle').checked=tipsOn();$('tips-toggle').onchange=e=>setTips(e.target.checked);
  const groupSetting=$('group-hikes'),groupStatus=$('group-hikes-status');
  const groupHelp='Show shared hikes and my stats to people I hike with (both must opt in)';
  let groupSettingsRequest=0;
  window.addEventListener('server-recovered',()=>{if(page==='settings')loadGroupSettings();});
  const consentStatus=text=>{groupSetting.title=say(text);groupStatus.textContent=groupSetting.title;};
  const consentOffline='Connect to your server to view or change group hike consent.';
  window.addEventListener('server-unreachable',()=>{if(page==='settings'){groupSettingsRequest++;groupSetting.disabled=true;consentStatus(consentOffline);}});
  async function loadGroupSettings(){
    const request=++groupSettingsRequest;groupSetting.disabled=true;if(serverDown()){consentStatus(consentOffline);return;}consentStatus('Checking group hike consent…');
    try{const value=await ctx.api('member-settings');if(request!==groupSettingsRequest)return;groupSetting.checked=value.groupHikes;groupSetting.disabled=false;consentStatus(groupHelp);}
    catch{if(request===groupSettingsRequest)consentStatus(consentOffline);}
  }
  groupSetting.onchange=async()=>{
    const checked=groupSetting.checked,request=++groupSettingsRequest;groupSetting.disabled=true;consentStatus('Saving group hike consent…');
    try{const value=await ctx.api('member-settings','PUT',{groupHikes:checked});if(request!==groupSettingsRequest)return;groupSetting.checked=value.groupHikes;consentStatus(groupHelp);}
    catch(e){if(request!==groupSettingsRequest)return;groupSetting.checked=!checked;consentStatus('Could not save group hike consent: '+e.message);}
    finally{if(request===groupSettingsRequest)groupSetting.disabled=serverDown();}
  };
  function close(){$('detail-chip').hidden=true;clearPreview();clearProfileDot();queueMicrotask(()=>window.dispatchEvent(new CustomEvent('pagechange')));queueMicrotask(()=>syncAwake());setState('closed');page=null;delete document.body.dataset.page;document.querySelectorAll('.tabbar [data-tab]').forEach(b=>{b.classList.remove('active');b.setAttribute('aria-current','false');});}
  // app.js asks for 'open' (show the panel) or 'peek' (get out of the way of the map).
  window.addEventListener('sheet',e=>{if(e.detail==='peek'){if(!['closed','tucked','dock'].includes(state))setState(page==='plan'?'peek':'closed');}else if(['closed','peek','tucked','dock'].includes(state))setState('half');});
  // app.js switches panels itself (new route, GPX import, opening a route); keep the sheet in step.
  window.addEventListener('tabchange',e=>{const name=e.detail;if(!switching&&['plan','routes','activities'].includes(name)){navigateAway();title.textContent={plan:'Edit route',routes:'My Content',activities:'Record'}[name];show(name);}});
  window.addEventListener('close-detail',()=>{if(page==='detail')close();});
  window.addEventListener('open-detail',e=>{if(page==='plan'){e.stopImmediatePropagation();toast('Close the planner with × first.');return;}// editing ends only with ×
    const {item,activity,fit}=e.detail;open('detail',{from:page,size:'half',present:()=>{if(!desktop.matches)setState('half');renderDetail(item,activity,fit);}});});
  // What's new: recent changes and the history of every update, as a page that ← takes back to Settings.
  function openWhatsNew(){
    if(page==='plan'){toast('Close the planner with × first.');return;}
    open('detail',{from:'settings',size:'full',present:()=>{clearProfileDot();clearPreview();sheet.dataset.detail='';
      detailItem={item:{name:"What's new"},activity:'whatsnew',back:()=>open('settings'),restore:openWhatsNew};
      title.textContent="What's new";$('detail-chip').hidden=true;renderWhatsNew($('detail-body'));}});}
  $('whats-new-open').onclick=openWhatsNew;
  function openPoi({poi,data,forecast,control},back){
    if(page==='plan'||ctx.getDoc()?._editing){
      control?.abort();toast('Close the planner with × first.');return;
    }
    if(!back){
      const origin=page,detail=detailItem;
      if(!origin||state==='closed')back=close;
      else if(origin!=='detail')back=()=>open(origin);
      else if(detail?.activity==='poi')back=detail.back;
      else if(detail?.activity==='markups')back=()=>window.dispatchEvent(new CustomEvent('open-waypoint',{detail:{item:detail.item,back:detail.back}}));
      else if(detail)back=()=>open('detail',{present:()=>renderDetail(detail.item,detail.activity)});
    }
    open('detail',{from:page,present:()=>{
      clearProfileDot();clearPreview();
      const starts=data?.trailheads||[],origin=navigation;
      sheet.dataset.detail='';const shown=detailItem={item:poi,activity:'poi',back,
        restore:()=>openPoi({poi,data,forecast},back)};
      detailTitle(poi,'poi');paintChip(poi,'poi');
      let selectedStart;
      // A searched trail is already drawn and its trailheads badged (tools.markSearch): no second set of pins.
      const pins=poi.ends?()=>{}:tools.poiPins(poi,starts,()=>selectedStart);
      clearPoi=()=>{control?.abort();pins();detailFit=0;document.body.style.removeProperty('--detail-fit');};
      let conditions={},updateConditions;
      shown.draw=()=>{updateConditions=renderPoi({body:$('detail-body'),poi,data,conditions,
        bookmark:()=>tools.dropWaypoint(poi,poi),
        directions:()=>window.open(`https://maps.apple.com/?daddr=${poi.lat},${poi.lng}${poi.kind==='parking'?'&dirflg=d':''}`,'_blank','noopener'),
        center:t=>{selectedStart=t;tools.getScene3D()?.triggerRepaint();if(!desktop.matches)setState('peek');ctx.fit([t]);},
        edit:poi.path?()=>{unmark();ctx.editCopy?.({name:poi.name,points:poi.path,routing:poi.routing});}:null,
        plan:async(t,p)=>{
          if(!await ctx.newRoute())return;
          // A trail: from the chosen trailhead to its other end, along the trail where the walking graph has it.
          startSnappedRoute();await ctx.routeBetween(t,poi.ends?.find(x=>x!==t)||p);
        }});};
      shown.draw();
      forecast.then(value=>{if(currentDetail(poi,origin)){conditions={...value,done:true};updateConditions(conditions);}});
      if(!desktop.matches){fitDetail();setState('half');}
      // Once the pane has settled, frame the whole of it (a trail's full line, else the place and its trailheads) in the
      // map left above the pane: on the 3D view when it's open, so the 2D map never drags the 3D camera.
      setTimeout(()=>{if(!currentDetail(poi,origin))return;const scene=document.body.classList.contains('is-3d')?tools.getScene3D?.():null;
        ctx.fit(poi.path?.length>1?poi.path:[poi,...starts],{animate:true,scene});},desktop.matches?0:380);
    }});
  }
  window.addEventListener('open-poi',e=>openPoi(e.detail));
  // Leaving the editor with an empty draft offers to discard it (app.js closeEmptyDraft).
  $('collapse-panel').onclick=async()=>{if(page==='plan')await ctx.closeEmptyDraft?.();close();};
  // Share while editing: plan together right away (the route is saved first if needed); people are invited to edit.
  $('plan-share').onclick=()=>ctx.prepareShare(item=>{if(page==='plan')return sharePanel(item,false,{editor:true});});
  $('nav-close').onclick=close;
  // Send to phone from the editor, once the route is saved (the button follows whichever route is open).
  {const b=$('plan-phone'),wrap=el('span',{className:'phone-wrap'});b.replaceWith(wrap);wrap.append(b,sendButton(b,{get id(){return ctx.getDoc().id;},get name(){return ctx.getDoc().name;}}));}
  $('sheet-back').onclick=()=>{
    if(page==='detail'&&detailItem?.back)return detailItem.back();
    if(page==='plan'){const d=ctx.getDoc(),item=d.updatedAt&&!d.draft&&ctx.getRoutes().find(r=>r.id===d.id);
      if(item){close();return window.dispatchEvent(new CustomEvent('open-detail',{detail:{item,activity:false}}));}return open('routes');}
    open(previous||'routes');};
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!document.querySelector('dialog[open]')){if(closePopovers({restoreFocus:true}))e.preventDefault();else if(state!=='closed'&&page!=='plan')close();}});

  // Drag the grip or header between peek, half and full (phones only).
  let drag=null;
  // Taps and drags in the title field select and edit text: they never resize or close the panel.
  // Collapsed (peek), the whole pane is the handle: a drag from anywhere on it resizes, and a tap on its title field
  // still edits the title (a field only takes part once the finger has moved).
  // The phone's trim sheet has one size: no drag resizes it.
  const startDrag=e=>{if(desktop.matches||document.body.classList.contains('trimming'))return;const field=e.target.closest('input,textarea,select,[contenteditable]'),inPlan=e.currentTarget===sheetBody||e.currentTarget===dockHandle,detailTop=page==='detail'&&state==='peek'&&e.currentTarget===sheet.querySelector('.sheet-header'),fromBody=inPlan||detailTop;
    if(inPlan&&(!['peek','dock'].includes(state)||page!=='plan'))return;if(e.target.closest('button,a,summary,label,.profile svg')||field&&!fromBody)return;
    drag={y:e.clientY,h:sheet.getBoundingClientRect().height,id:e.pointerId,field,handle:e.currentTarget,captured:false,P:heights().peek};
    if(!field){sheet.classList.add('dragging');e.currentTarget.setPointerCapture(e.pointerId);drag.captured=true;}};
  const moveDrag=e=>{if(!drag||e.pointerId!==drag.id)return;
    if(!drag.captured){if(Math.abs(e.clientY-drag.y)<6)return;drag.field?.blur();sheet.classList.add('dragging');drag.handle.setPointerCapture(e.pointerId);drag.captured=true;}
    const want=Math.min(heights().full,drag.h+(drag.y-e.clientY));drag.vh=want;
    // Lifted from the buttons alone, the pane shows its strip again as it rises.
    if(page==='plan'&&sheet.dataset.state==='dock'&&want>heights().dock+12)sheet.dataset.state='peek';
    if(page==='plan'||page==='detail'){const open=want>drag.P+24;if(open&&sheet.dataset.state==='peek')sheet.dataset.state='half';else if(!open&&sheet.dataset.state!=='peek'&&state==='peek')sheet.dataset.state='peek';}
    // The planner below its strip keeps its size and slides down instead (its × never lands on Save).
    if(page==='plan'){const P=drag.P;if(want<P){sheet.style.height=P+'px';sheet.style.transform=`translateY(${Math.min(P,P-want)}px)`;return;}sheet.style.transform='';}
    const h=Math.max(60,want);sheet.style.height=h+'px';};
  const endDrag=e=>{if(!drag||e.pointerId!==drag.id)return;if(e.type==='pointercancel'){sheet.classList.remove('dragging');drag=null;setState(state);return;}const drag0=drag,h=drag.vh??sheet.getBoundingClientRect().height,moved=Math.abs(e.clientY-drag.y);sheet.classList.remove('dragging');drag=null;
    if(!drag0.captured&&moved>=6)return;
    if(moved<6){if(drag0.field&&!(page==='detail'&&state==='peek'))return;setState(state==='dock'?'peek':state==='peek'?'half':state==='half'?'full':'half');return;}
    const H=heights(),plan=page==='plan'&&!desktop.matches,options=plan?['dock','peek','half','full']:['peek','half','full'];let best=options.reduce((a,b)=>Math.abs(H[a]-h)<Math.abs(H[b]-h)?a:b);
    // Below the planner's buttons-only position it tucks away to the edit button; other pages close below their strip.
    if(plan?h<H.dock*.6:h<Math.max(H.peek*.6,H.peek-24))best=plan?'tucked':'closed';best==='closed'?close():setState(best);};
  // The collapsed planner drags from its body and from the tools' dock (between and around its buttons).
  const sheetBody=sheet.querySelector('.sheet-body'),dockHandle=$('plan-dock');
  for(const handle of [$('sheet-grip'),sheet.querySelector('.sheet-header'),sheetBody,dockHandle].filter(Boolean)){handle.addEventListener('pointerdown',startDrag);handle.addEventListener('pointermove',moveDrag);handle.addEventListener('pointerup',endDrag);handle.addEventListener('pointercancel',endDrag);}
  const grip=$('sheet-grip');grip.removeAttribute('aria-hidden');grip.setAttribute('role','button');grip.tabIndex=0;grip.setAttribute('aria-label','Resize panel');
  const cycle=()=>{if(!desktop.matches&&document.body.classList.contains('trimming'))return;setState(state==='peek'?'half':state==='half'?'full':'peek');grip.setAttribute('aria-expanded',String(state==='full'));};
  grip.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();cycle();}});
  desktop.addEventListener('change',()=>setState(state));
  // ---- The tools bar while viewing: folded to Tools and +; + merges them and the bar grows back (planning: always open).
  {const bar=document.querySelector('.tools-bar'),plus=bar?.querySelector('.tb-plus'),tools=bar?.querySelector('.tb-tools');
    if(bar&&plus&&tools){const reduce=matchMedia('(prefers-reduced-motion: reduce)');
      const drawing=()=>!!document.querySelector('.drawing-banner:not([hidden])');
      // One timer per phase, cleared when another phase starts (a stale one must never cut a later run short).
      let phase=null;const later=(fn,ms)=>{clearTimeout(phase);phase=setTimeout(fn,ms);};
      // The bar's size glides from what it is now to what it becomes after `change` (its height in a column, its width
      // in a row); the icons inside never scale with it.
      let sizing=null;
      const stop=()=>{clearTimeout(sizing);bar.classList.remove('sizing');bar.style.width=bar.style.height='';};
      const resize=change=>{const d=getComputedStyle(bar).flexDirection==='row'?'width':'height',from=bar.getBoundingClientRect()[d];
        stop();change();const to=bar.getBoundingClientRect()[d];
        if(Math.abs(to-from)<1)return;bar.style[d]=from+'px';void bar.offsetWidth;bar.classList.add('sizing');bar.style[d]=to+'px';
        const ended=e=>{if(e.target!==bar||e.propertyName!==d)return;bar.removeEventListener('transitionend',ended);stop();};
        bar.addEventListener('transitionend',ended);sizing=setTimeout(()=>{bar.removeEventListener('transitionend',ended);stop();},700);};
      const fold=(animate=true)=>{if(desktop.matches||drawing()||bar.classList.contains('merging')||bar.classList.contains('fading')||document.body.classList.contains('tools-collapsed'))return;bar.classList.remove('expanding');
        // Checked again once the tools have faded: a tool started, the planner reopened or a wide screen keep it open.
        const shut=()=>{if(desktop.matches||drawing()||page==='plan'){bar.classList.remove('fading');return;}
          if(!animate||reduce.matches){bar.classList.remove('fading');stop();document.body.classList.add('tools-collapsed');plus.removeAttribute('aria-hidden');return;}
          resize(()=>{bar.classList.remove('fading');document.body.classList.add('tools-collapsed');plus.removeAttribute('aria-hidden');bar.classList.add('splitting');});later(()=>bar.classList.remove('splitting'),600);};
        if(!animate||reduce.matches)return shut();bar.classList.add('fading');later(shut,180);};
      desktop.addEventListener('change',()=>{if(desktop.matches){stop();document.body.classList.remove('tools-collapsed');}else if(page!=='plan')fold();});
      fold(false);
      // The two merge into one bubble that grows back into the whole bar (then: `then`, e.g. starting a route).
      const unfold=then=>{if(bar.classList.contains('merging'))return;const open=()=>{document.body.classList.remove('tools-collapsed');if(then)then();else bar.querySelector('[data-create="route"]')?.focus({preventScroll:true});};
        if(reduce.matches)return open();
        bar.classList.remove('splitting','fading');bar.classList.add('merging');
        later(()=>{resize(()=>{bar.classList.remove('merging');plus.setAttribute('aria-hidden','true');open();bar.classList.add('expanding');});later(()=>bar.classList.remove('expanding'),750);},300);};
      // +: a new route, drawn snapped to trails, while the bar morphs into the planner's tools.
      plus.onclick=async()=>{if(bar.classList.contains('merging')||!await ctx.newRoute())return;
        unfold(startSnappedRoute);};
      // The rolodex: its faces are the bar's own Measure and Area icons; swiping inside it rolls, a tap starts the face.
      {const ROLL=[['measure','Measure'],['area','Area'],['waypoint','Bookmark']],strip=tools.querySelector('.roll-strip');
        let saved=null;try{saved=localStorage.getItem('route-crafter-roll');}catch{}let at=Math.max(0,ROLL.findIndex(([k])=>k===saved));
        for(const [k] of ROLL){const face=document.createElement('span');face.className='roll-face';face.innerHTML=bar.querySelector(`[data-create="${k}"] svg`)?.outerHTML||'';strip.append(face);}
        const show=(dir=0)=>{strip.style.transform=`translateY(${-at*24}px)`;/* one 24 px face per step */const [,name]=ROLL[at],other=ROLL[(at+1)%ROLL.length][1];
          tools.setAttribute('aria-label',`${name}. Swipe or use the arrow keys for ${other}`);tools.setAttribute('aria-roledescription','tool switcher');tools.title=`${name} (swipe for ${other})`;
          if(dir){tools.classList.remove('jiggle');void tools.offsetWidth;tools.classList.add('jiggle');}};
        const busy=()=>bar.classList.contains('merging')||bar.classList.contains('splitting')||bar.classList.contains('fading');tools.addEventListener('animationend',()=>tools.classList.remove('jiggle'));
        const roll=dir=>{if(busy())return;at=(at+dir+ROLL.length)%ROLL.length;try{localStorage.setItem('route-crafter-roll',ROLL[at][0]);}catch{}show(dir);};
        show();
        installToolRoller(tools,roll,()=>{if(!busy())createActions[ROLL[at][0]]();});}
      // Panning the map while viewing folds it again (a tool in use, or planning, keeps it open).
      map.on('dragstart',()=>{if(page!=='plan')fold(false);});window.addEventListener('map-focus',()=>{if(page!=='plan')fold(false);});// 3D: map-focus on a user's move
      // The planner always shows the whole bar: open it there (whichever way the planner opened), so closing it folds
      // with the animation from the whole bar.
      window.addEventListener('pagechange',()=>{if(page==='plan'){document.body.classList.remove('tools-collapsed');bar.classList.remove('splitting','fading');}else fold();});}}
  {const resume=$('plan-resume');if(resume)resume.onclick=()=>{setState('peek');$('sheet-grip').focus({preventScroll:true});};}
  // Phones: the planner's tools in a dock under the pane's body (index.html #plan-dock), so they stay put while the pane
  // is dragged and everything else is revealed above them; on wider screens they go back into the planner.
  {const dock=$('plan-dock'),actions=document.querySelector('#editor .route-actions'),save=$('save');
    if(dock&&actions&&save){
      const home=document.createComment('route tools'),homeSave=document.createComment('save');
      const menu=$('dock-options'),extra=[$('reverse'),$('out-back'),$('fit')];
      actions.before(home);save.before(homeSave);
      const closeMenu=()=>{menu.hidden=true;$('dock-more').setAttribute('aria-expanded','false');};
      const place=()=>{
        closeMenu();
        if(desktop.matches){
          $('clear-route').before(...extra);home.after(actions);homeSave.after(save);
        }else{
          dock.prepend(actions);menu.append(...extra);dock.append(save);
        }
      };
      menu.addEventListener('click',e=>{if(e.target.closest('button')){closeMenu();$('dock-more').focus({preventScroll:true});}});
      window.addEventListener('sheetstate',closeMenu);
      place();desktop.addEventListener('change',place);
    }}
  addEventListener('resize',()=>{if(state!=='closed')setState(state);});

  // ---- Tab bar ----
  // On a phone's details page the tab bar folds into one round button; tapping it unfolds the bar.
  // Grid icon unfolds the bar; once open the same spot shows ▾ and folds it again.
  // While a hike records, the folded button is the red Navigate button: it opens the active hike.
  function paintTabHandle(){
    const openMenu=document.body.classList.contains('tabs-open'),recording=document.body.classList.contains('recording')&&state==='closed';
    $('tab-handle').title=openMenu?'Close menu':recording?'Open recording':'Menu';
    $('tab-handle').setAttribute('aria-label',openMenu?'Hide the main menu':recording?'Open recording':'Show the main menu');
  }
  function foldTabs(){document.body.classList.remove('tabs-open');paintTabHandle();}
  $('tab-handle').onclick=()=>{if(document.body.classList.contains('recording')&&!document.body.classList.contains('tabs-open')&&state==='closed')return open('activities');document.body.classList.toggle('tabs-open');paintTabHandle();};
  window.addEventListener('pagechange',foldTabs);window.addEventListener('sheetstate',paintTabHandle);
  document.addEventListener('pointerdown',e=>{if(document.body.classList.contains('tabs-open')&&!e.target.closest('.tabbar'))foldTabs();},true);
  document.querySelectorAll('.tabbar [data-tab]').forEach(b=>b.onclick=()=>{const name=b.dataset.tab;if(page===name&&state!=='closed'&&state!=='peek')return close();open(name);});
  window.addEventListener('open-devices',()=>{closePopovers();open('settings',{size:'full'});requestAnimationFrame(()=>$('device-list').previousElementSibling?.scrollIntoView({block:'start'}));});
  document.querySelectorAll('[data-open-page]').forEach(b=>b.onclick=()=>{closePopovers();open(b.dataset.openPage,{size:'full'});const section=b.dataset.section&&document.querySelector(`[data-section="${b.dataset.section}"]:not([data-open-page])`);section?.scrollIntoView({block:'start'});});
  document.querySelectorAll('[data-content-tab]').forEach(b=>b.onclick=()=>{document.querySelectorAll('[data-content-tab]').forEach(t=>{t.classList.toggle('selected',t===b);t.setAttribute('aria-selected',String(t===b));});document.querySelectorAll('[data-content-pane]').forEach(p=>p.hidden=p.dataset.contentPane!==b.dataset.contentTab);$('library-actions').hidden=b.dataset.contentTab==='shared';if(b.dataset.contentTab==='markups')tools.refresh().catch(()=>{});if(b.dataset.contentTab==='shared')loadShared();});

  // ---- Popovers: mode chip, create menu, layers ----
  const popovers=[[$('mode-tool'),$('mode-menu')],[$('layers-button'),$('layers-popover')],[$('dock-more'),$('dock-options')]];
  const closePopovers=options=>closeMapPopovers(popovers,options);
  window.addEventListener('dismiss-map-popover',e=>{if(popovers.some(([,panel])=>!panel.hidden&&panel.getClientRects().length)&&closePopovers())e.preventDefault();});
  for(const [button,panel] of popovers)button.onclick=e=>{e.stopPropagation();const opening=panel.hidden;closePopovers({except:panel});panel.hidden=!opening;button.setAttribute('aria-expanded',String(opening));if(opening)panel.querySelector('button,label')?.focus();};
  document.addEventListener('click',e=>{if(e.target.closest('.popover,[aria-haspopup]'))return;if(closePopovers()&&e.target.closest('#map,#map3d')){e.stopPropagation();e.preventDefault();}},true);

  const snap=$('snap-mode');
  // The toolbar's draw-mode button shows the current mode's icon; its menu lists all three.
  const shortMode={snap:'Snap',point:'Straight',trace:'Trace'};
  const syncMode=()=>{const item=document.querySelector(`#mode-menu [data-snap="${snap.value}"]`);if(item){$('mode-tool-label').textContent=shortMode[snap.value];$('mode-tool-icon').innerHTML=item.querySelector('svg').outerHTML;$('mode-tool').setAttribute('aria-label',item.querySelector('b').textContent+' drawing mode');$('mode-tool').dataset.tip=item.querySelector('b').textContent;}document.querySelectorAll('#mode-menu [data-snap]').forEach(b=>b.setAttribute('aria-checked',String(b.dataset.snap===snap.value)));};
  document.querySelectorAll('#mode-menu [data-snap]').forEach(b=>b.onclick=()=>{snap.value=b.dataset.snap;snap.dispatchEvent(new Event('change'));closePopovers();$('mode-tool').focus({preventScroll:true});});
  // Toolbar tools show their name as a tooltip on hover (style.css), not the browser's delayed title box.
  document.querySelectorAll('.tools-bar button[title]').forEach(b=>{b.dataset.tip??=b.title;b.removeAttribute('title');});
  syncMode();snap.addEventListener('change',syncMode);// any change (the + button, keys) shows on the mode button

  // Record a hike: one tap starts recording. In the app the iPhone records (background GPS, route alerts for the open,
  // saved route); in a browser the planner records while the page stays open.
  const browserRecord=$('record').onclick;
  async function recordHike(){
    if(!embedded&&$('record').disabled)return;
    if(!embedded&&document.body.matches('.recording,.pending-recording'))return open('activities');
    // A hike already recording (on this phone or the Watch): show it, never start another.
    if(embedded&&(phoneRecording||watchRecording))return native({type:'tab',tab:'record'});
    const d=ctx.recordingRoute(),far=!!d&&navMatch(d)?.offRoute>5000;
    if(embedded){
      // No saved route chosen (an unsaved draft too): a free hike.
      const routeId=(watchRecording?watchRecording.routeId:nativeRouteId(d))??null;
      return native({type:'tab',tab:'record',routeId,start:true,confirmWatch:!!watchRecording,farRoute:!watchRecording&&far&&!!d?.id});
    }
    if(far&&!await ask({title:'Follow this distant route?',message:'The route is over 5 km away. Choose Free hike or pick a nearby route in Record.',confirm:'Follow anyway',cancel:'Choose a hike'})){
      open('activities');return pickTrackRoute();
    }
    open('activities');return browserRecord?.();
  }
  // ⋯ on the start card: route guidance, Show my location and the recording note.
  $('nav-more-button').onclick=()=>{const more=$('nav-more'),open=more.hidden;more.hidden=!open;$('nav-more-button').setAttribute('aria-expanded',String(open));};
  function startSnappedRoute(){
    const snap=$('snap-mode');if(snap&&snap.value!=='snap'){snap.value='snap';snap.dispatchEvent(new Event('change'));}
    startRoute();
  }
  // Straight to the compact planner: opening at half height first made the pane (and the bar above it) rise, then drop back.
  const startRoute=()=>{open('plan',{size:'peek'});ctx.setMode('draw');if(state!=='peek')setState('peek');};
  const createActions={
    record:recordHike,
    // Create route always starts a new, empty route where you are looking; the map does not move. A saved route is
    // changed from its page (Edit route). Unsaved changes to the open route are confirmed first.
    route:async()=>{if(await ctx.newRoute())startRoute();},
    waypoint:()=>{close();tools.begin('waypoint');},
    area:()=>{close();tools.begin('area');},
    measure:()=>{close();tools.begin('line');},
  };
  document.querySelectorAll('#create-menu [data-create], .tools-bar [data-create]').forEach(b=>b.onclick=()=>{closePopovers();createActions[b.dataset.create]();});

  // ---- Search: the round button at the top left opens into a field across the top ----
  const searchForm=$('map-search'),searchInput=$('map-search-input'),searchResults=$('map-search-results');
  // `searchRequest` counts every change (typing, Enter, closing): an answer for an older one is dropped.
  let searchRequest=0,suggestTimer=0,shown=[],ranked=[],active=-1;
  // Opening search collapses whatever pane is up (the editor to its lowest step, anything else to its header), so the
  // search and its results have the screen to themselves.
  const searchOpen=on=>{searchRequest++;clearTimeout(suggestTimer);if(on&&!document.body.classList.contains('search-open')&&state!=='closed'&&!desktop.matches)setState(page==='plan'?'tucked':'peek');
    document.body.classList.toggle('search-open',on);$('search-button').setAttribute('aria-expanded',String(on));
    searchInput.tabIndex=$('map-search-close').tabIndex=on?0:-1;
    clearSuggestions();if(on)setTimeout(()=>searchInput.focus(),60);else{searchInput.blur();searchInput.value='';}};
  // An empty search shows nothing under the box: suggestions appear from the second character typed.
  const clearSuggestions=()=>{shown=[];ranked=[];active=-1;searchResults.replaceChildren();searchResults.hidden=true;searchResults.classList.remove('suggest');searchResults.removeAttribute('role');
    searchInput.setAttribute('aria-expanded','false');searchInput.removeAttribute('aria-activedescendant');};
  // A pick flies there and marks it: a trail with its whole line and a trailhead badge at each end (its extent and lines
  // from the trail service), anything else with one badge. The marks stay until the next search or an opened route.
  let markRequest=0;
  const coordName=c=>`${Math.abs(c.lat).toFixed(5)}° ${c.lat<0?'S':'N'}, ${Math.abs(c.lng).toFixed(5)}° ${c.lng<0?'W':'E'}`;
  const unmark=()=>{markRequest++;tools.markSearch(null);};
  window.addEventListener('preview-shown',unmark);
  // The picked trail deselected by a tap elsewhere on the map (tools.js): close its details if open.
  window.addEventListener('search-deselected',()=>{markRequest++;
    if(page==='detail'&&detailItem?.activity==='poi'&&detailItem.item?.kind==='trail')close();});
  const hasBox=p=>Array.isArray(p.bbox)&&p.bbox.length===4&&p.bbox.every(Number.isFinite);
  const pick=p=>{
    // A trail named on the map tiles on screen comes without its extent (it often shows before the server's answer):
    // ask the server for the same trail, so it's drawn whole and opens its details. Unknown there: a place, as before.
    if(p.category==='trail'&&!hasBox(p)&&!serverDown()&&!p.looked){const request=++markRequest,name=p.name.trim().toLowerCase();
      tools.markSearch(null);searchOpen(false);tools.flyToPlace({lat:p.lat,lng:p.lng,zoom:SUGGEST_ZOOM.trail,name:p.name});
      ctx.api(`search/suggest?q=${encodeURIComponent(p.name)}&lat=${p.lat.toFixed(3)}&lng=${p.lng.toFixed(3)}`).catch(()=>null).then(r=>{if(request!==markRequest)return;
        const found=(r?.results||[]).filter(t=>t?.category==='trail'&&hasBox(t)&&String(t.name).trim().toLowerCase()===name)
          .sort((a,b)=>suggestMetres(p,a)-suggestMetres(p,b))[0];
        pick(found||{...p,looked:true});});return;}
    const request=++markRequest,trail=p.category==='trail'&&hasBox(p);
    tools.markSearch(null);searchOpen(false);
    tools.flyToPlace(trail?{bbox:p.bbox,name:p.name}:{lat:p.lat,lng:p.lng,zoom:SUGGEST_ZOOM[p.category]??13,name:p.name});
    const place={badges:[{lat:p.lat,lng:p.lng,label:p.name,icon:p.category==='coordinates'?SUGGEST_ICONS.place:SUGGEST_ICONS[p.category]||SUGGEST_ICONS.other}]};
    if(!trail)return tools.markSearch(place);
    const [w,s,e,n]=p.bbox;
    ctx.api(`trails/route?${new URLSearchParams({name:p.name,s,w,n,e})}`).then(r=>{if(request!==markRequest)return;
      if(!r?.lines?.length)return tools.markSearch(place);
      const ends=(r.ends||[]).map(t=>({...t,name:'Trailhead',distanceKm:suggestMetres(p,t)/1000}));
      // Name the two ends by the side they're on ("West trailhead"), so the details can tell them apart.
      if(ends.length===2){const [a,b]=ends,ew=Math.abs(a.lng-b.lng)*Math.cos(a.lat*Math.PI/180)>Math.abs(a.lat-b.lat);
        a.name=(ew?(a.lng<b.lng?'West':'East'):(a.lat>b.lat?'North':'South'))+' trailhead';b.name=(ew?(a.lng<b.lng?'East':'West'):(a.lat>b.lat?'South':'North'))+' trailhead';}
      const open=()=>openTrail(p,ends,r.path,r.gaps);
      // One badge, just the icon, at the trailhead (the server puts the end a car can reach first).
      tools.markSearch({lines:r.lines,badges:ends.slice(0,1).map(t=>({...t,label:'',title:t.name,icon:SUGGEST_ICONS.trailhead})),open});
      open();
    }).catch(()=>{if(request===markRequest)tools.markSearch(place);});};
  // A searched trail's details: length, where it is, its weather, its trailheads, and "Plan route" from one end to the other.
  const openTrail=(p,ends,path,gaps)=>{const routing=path?.length>1?routingFromTrail(path.map(([lng,lat])=>({lat,lng})),{gaps:gaps||[]}):null;
    const control=new AbortController(),poi={name:p.name,lat:p.lat,lng:p.lng,kind:'trail',km:p.lengthKm,ends,...(routing?{routing,path:flatten(routing)}:{})};
    const forecast=poiForecast(path=>ctx.api(path,'GET',undefined,{signal:control.signal}),poi).catch(()=>({}));
    openPoi({poi,data:{trailheads:ends},forecast,control});};
  // One row: the category icon on the left, the name, then category · region · distance from the map centre.
  // Names come from outside data: text only, never markup (the icon is constant markup chosen by a checked category).
  const searchRow=(p,i)=>{const b=el('button',{type:'button',className:'search-row-item',onclick:()=>pick(p)});
    if(i!=null)Object.assign(b,{id:'search-option-'+i,tabIndex:-1}),b.setAttribute('role','option'),b.setAttribute('aria-selected','false');
    const icon=el('span',{className:'search-icon'});icon.innerHTML=suggestIcon(p.category);
    const detail=[p.kind||SUGGEST_LABELS[p.category]||'Place',p.region,Number.isFinite(p.distance)?formatDistance(p.distance):''].filter(Boolean).join(' · ');
    b.append(icon,el('span',{className:'search-text'},el('b',{textContent:p.name}),el('small',{textContent:detail})));return b;};
  // As many rows as fit about 40% of the visible height (less with the iPhone keyboard up), best first; no inner scroll.
  const coarse=matchMedia('(pointer: coarse)');
  const rowsThatFit=()=>{const vv=window.visualViewport,box=searchForm.getBoundingClientRect();
    return suggestRows({height:vv?.height||innerHeight,top:box.bottom-(vv?.offsetTop||0)+8,box:box.height||52,row:coarse.matches?58:52});};
  const showCoordinateError=text=>{clearSuggestions();searchResults.replaceChildren(el('p',{className:'error',textContent:text}));searchResults.hidden=false;};
  const showSuggestions=list=>{const was=shown[active];ranked=list;shown=list.slice(0,rowsThatFit());
    if(!shown.length)return clearSuggestions();
    searchResults.classList.add('suggest');searchResults.setAttribute('role','listbox');searchResults.replaceChildren(...shown.map(searchRow));searchResults.hidden=false;
    searchInput.setAttribute('aria-expanded','true');
    // The row picked with the arrow keys stays picked when the server's answer joins the map's names.
    setActive(was?shown.findIndex(p=>p.name===was.name&&p.lat===was.lat&&p.lng===was.lng):-1);};
  const setActive=i=>{active=i;searchResults.querySelectorAll('[role=option]').forEach((b,j)=>{b.setAttribute('aria-selected',String(j===i));b.classList.toggle('active',j===i);});
    if(i>=0)searchInput.setAttribute('aria-activedescendant','search-option-'+i);else searchInput.removeAttribute('aria-activedescendant');};
  window.visualViewport?.addEventListener('resize',()=>{if(shown.length)showSuggestions(ranked);});
  // What search distances are measured from: the place you are looking at (the 3D view's centre when 3D is open, else
  // the map's). Lakes are looked for around it.
  function searchAnchor(){
    const scene=document.body.classList.contains('is-3d')?tools.getScene3D?.():null,c=scene?scene.getCenter():map.getCenter(),at={lat:c.lat,lng:c.lng};
    return {far:p=>suggestMetres(at,p),at};
  }
  const lakesNear=(q,a)=>{const where=a.box?{s:a.box.s.toFixed(4),w:a.box.w.toFixed(4),n:a.box.n.toFixed(4),e:a.box.e.toFixed(4)}:{lat:a.at.lat.toFixed(4),lng:a.at.lng.toFixed(4)};
    const ask=w=>ctx.api('lakes?'+new URLSearchParams({q,...w}));
    return ask(where).catch(e=>a.box&&e.status===413?ask({lat:a.at.lat.toFixed(4),lng:a.at.lng.toFixed(4)}):{lakes:[]}).catch(()=>({lakes:[]}))
      .then(r=>(r?.lakes||[]).map(l=>({name:l.name,lat:l.lat,lng:l.lng,category:'water',region:''})));};
  async function suggest(q,request){
    const anchor=searchAnchor(),center=anchor.at,lake=isLakeQuery(q);
    // Names in the map tiles already loaded (2D, and the 3D scene when open): instant, and all there is offline.
    let local=[];try{local=tileSuggestions([map._ml,tools.getScene3D?.()].filter(Boolean),q,{center});}catch{}
    // "lake": every lake, nearest the view first. Anything else: best name match, then nearest.
    const rank=items=>lake?nearestFirst(items.filter(i=>i.category==='water'),anchor.far,8):rankSuggestions(items,q,anchor.at,8,anchor.far);
    showSuggestions(rank(local));
    if(serverDown())return;
    // Quietly local-only when the server cannot be reached: no error under every keystroke.
    const lakes=q.length>=3?lakesNear(q,anchor):Promise.resolve([]);
    const r=lake?null:await ctx.api(`search/suggest?q=${encodeURIComponent(q)}&lat=${anchor.at.lat.toFixed(3)}&lng=${anchor.at.lng.toFixed(3)}`).catch(()=>null);
    const found=await lakes;if(request!==searchRequest)return;
    showSuggestions(rank([...local,...(Array.isArray(r?.results)?r.results:[]),...found]));}
  // A picked trail stays marked (and selected) while you search again: the next pick replaces it.
  $('search-button').onclick=()=>{searchOpen(!document.body.classList.contains('search-open'));};
  $('map-search-close').onclick=()=>searchOpen(false);
  searchInput.addEventListener('input',()=>{const request=++searchRequest,q=searchInput.value.trim();clearTimeout(suggestTimer);
    if(!searchResults.classList.contains('suggest'))clearSuggestions();// Enter's results or a message: gone once you type
    // Coordinates in any common form: one suggestion that goes straight there.
    const at=parseCoordinates(q);
    if(at){if(at.error)return showCoordinateError(at.error);return showSuggestions([{name:coordName(at),lat:at.lat,lng:at.lng,category:'coordinates',region:'',distance:suggestMetres(searchAnchor().at,at)}]);}
    if(q.length<2)return clearSuggestions();
    suggestTimer=setTimeout(()=>suggest(q,request),200);});
  searchInput.addEventListener('keydown',e=>{
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();searchOpen(false);}
    else if((e.key==='ArrowDown'||e.key==='ArrowUp')&&shown.length){e.preventDefault();e.stopPropagation();const step=e.key==='ArrowDown'?1:-1;
      setActive(active<0?(step>0?0:shown.length-1):(active+step+shown.length)%shown.length);}
    else if(e.key==='Enter'&&!e.isComposing&&shown[active]){e.preventDefault();pick(shown[active]);}});
  searchForm.onsubmit=async e=>{e.preventDefault();const request=++searchRequest,q=searchInput.value.trim();clearTimeout(suggestTimer);if(!q)return;
    const coords=parseCoordinates(q);
    clearSuggestions();
    if(coords){if(coords.error){searchResults.replaceChildren(el('p',{className:'error',textContent:coords.error}));searchResults.hidden=false;return;}return pick({name:coordName(coords),lat:coords.lat,lng:coords.lng,category:'coordinates'});}
    searchResults.replaceChildren(el('p',{className:'helper',textContent:'Searching…'}));searchResults.hidden=false;
    try{const c=searchAnchor().at,r=await ctx.api(`search/suggest?q=${encodeURIComponent(q)}&lat=${c.lat.toFixed(3)}&lng=${c.lng.toFixed(3)}`);if(request!==searchRequest)return;
      const items=(r.results||[]).filter(p=>typeof p?.name==='string'&&Number.isFinite(p.lat)&&Number.isFinite(p.lng))
        .map(p=>searchRow({...p,distance:suggestMetres(c,p)}));
      searchResults.replaceChildren(...(items.length?items:[el('p',{className:'helper',textContent:'No named place found. Try coordinates for remote places.'})]));}
    catch(err){if(request!==searchRequest)return;searchResults.replaceChildren(el('p',{className:'error',textContent:err.message}));}};
  // Opening a panel or tapping the map (2D or 3D) closes the search.
  window.addEventListener('pagechange',()=>{if(document.body.classList.contains('search-open'))searchOpen(false);});
  map.on('click',()=>{if(document.body.classList.contains('search-open'))searchOpen(false);});
  window.addEventListener('dismiss-map-popover',()=>{if(document.body.classList.contains('search-open'))searchOpen(false);});
  $('view-3d').onclick=tools.toggle3D;
  // The Map layers list is rebuilt when Settings → Maps changes, so listen on the picker, not each button.
  const picker=document.querySelector('#layers-popover .layer-picker');
  picker.addEventListener('click',e=>{const b=e.target.closest('[data-layer]');if(b&&b.dataset.layer!=='hybrid')setTimeout(closePopovers,150);});

  // ---- Night mode: red-light display ----
  const nightKey='route-crafter-night',theme=document.querySelector('meta[name="theme-color"]');
  // ---- Inside the iPhone app: one tab bar, native recording and Health ----
  const embedded=/RouteCrafterApp\//.test(navigator.userAgent)&&!!window.webkit?.messageHandlers?.routecrafter;
  // Inside the app the planner is the screen: the map zooms itself, so the page must not (a fast double tap on Undo zoomed it).
  if(embedded)document.querySelector('meta[name=viewport]')?.setAttribute('content','width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content');
  const native=message=>{try{window.webkit.messageHandlers.routecrafter.postMessage(message);}catch{}};
  if(embedded){
    document.body.classList.add('embedded');$('app-section').hidden=false;
    document.querySelectorAll('[data-native-tab]').forEach(b=>b.onclick=()=>native({type:'tab',tab:b.dataset.nativeTab}));
    // The app's own settings, shown here so there is one Settings page: the app sends them and keeps what is changed.
    const appSettings=s=>{$('app-settings').hidden=false;
      document.querySelectorAll('[data-watch-theme]').forEach(b=>{const on=b.dataset.watchTheme===s.watchTheme;b.classList.toggle('selected',on);b.setAttribute('aria-checked',String(on));});
      $('watch-saver').checked=!!s.watchSaver;$('ask-remove').checked=!!s.askBeforeRemoving;};
    window.addEventListener('appsettings',e=>appSettings(e.detail||{}));
    document.querySelectorAll('[data-watch-theme]').forEach(b=>b.onclick=()=>native({type:'setting',key:'watchTheme',value:b.dataset.watchTheme}));
    $('watch-saver').onchange=e=>native({type:'setting',key:'watchSaver',value:e.target.checked});
    $('ask-remove').onchange=e=>native({type:'setting',key:'askBeforeRemoving',value:e.target.checked});
    // Background GPS lives in the app; keep the browser recorder only to recover or upload an older browser recording.
    $('record-label').textContent=/Recover|Retry|Stop|Finish/.test($('record').textContent)?$('record').textContent.trim():'Start';
    $('nav-more').querySelector('.helper').textContent='Recording continues with the iPhone locked.';
  }
  // Red-light night mode is for hiking after dark: available only while a hike is recording, off when it ends.
  let phoneRecording=!!window.plannerBoot?.recording,watchRecording=window.plannerBoot?.watch||null;
  let returnLeg=window.plannerBoot?.returnLeg;
  let recordingNow=phoneRecording||!!watchRecording;
  $('record').onclick=e=>/Recover|Retry|Stop|Finish/.test($('record').textContent)?browserRecord?.(e):recordHike();
  $('native-record').onclick=recordHike;
  function showPairedRecording(){
    const peer=watchRecording,active=!!peer||phoneRecording;
    $('paired-recording').hidden=!peer;
    if(peer){
      $('paired-title').textContent=phoneRecording?'Both devices recording':'Recording on Apple Watch';
      $('paired-route').textContent=(peer.routeName||'Free hike')+(peer.phase==='paused'?' · Paused':'');
      $('paired-stats').textContent=clock(peer.elapsed*1000)+' · '+formatDistance(peer.distance)+' · +'+formatElevation(peer.gain);
    }
    $('native-record').hidden=!active;
    $('native-record').textContent=phoneRecording?'Open iPhone recording':'Record on iPhone instead';
    // Older browser tracks still have their own recovery action.
    $('record').hidden=active&&!document.body.classList.contains('pending-recording');
    $('activity-panel').querySelector('.rec-stats').hidden=!!peer;
  }
  // Only a change made here (the moon button, N) is sent to the iPhone app; start-up, the app's own changes and the end
  // of a recording are not sent back, so a page reload cannot switch the app's night mode off and nothing echoes.
  // ---- Appearance: Auto follows the device; night mode (red light) takes over while it is on ----
  const THEME_KEY='route-crafter-theme',darkQuery=matchMedia('(prefers-color-scheme: dark)');
  const themePref=()=>{try{return localStorage.getItem(THEME_KEY)||window.plannerBoot?.appearance||'auto';}catch{return window.plannerBoot?.appearance||'auto';}};
  let lastAppearance=routeTheme();
  const paintThemeChoices=installThemeChoices(document.querySelectorAll('[data-theme-choice]'),choice=>{
    try{localStorage.setItem(THEME_KEY,choice);}catch{}
    applyTheme();
  });
  function applyTheme(){const pref=themePref(),dark=pref==='dark'||(pref==='auto'&&darkQuery.matches),night=document.body.classList.contains('night');
    document.body.classList.toggle('dark',dark&&!night);
    const appearance=routeTheme();
    if(appearance!==lastAppearance){lastAppearance=appearance;window.dispatchEvent(new CustomEvent('themechange'));}if(embedded)native({type:'appearance',choice:pref});if(!night)theme?.setAttribute('content',dark?'#0f1311':'#173e36');
    paintThemeChoices(pref);}
  darkQuery.addEventListener('change',applyTheme);
  function setNight(on,announce,tellApp=false){on=on&&recordingNow;if(embedded&&tellApp)native({type:'night',on});document.documentElement.classList.remove('night-boot');document.body.classList.toggle('night',on);if(on)theme?.setAttribute('content','#000000');applyTheme();$('night-toggle').setAttribute('aria-pressed',String(on));if(announce)toast(on?'Night mode on: red light only.':'Night mode off.');}
  applyTheme();
  $('night-toggle').onclick=()=>setNight(!document.body.classList.contains('night'),true,true);
  try{localStorage.removeItem(nightKey);}catch{}setNight(!!window.plannerBoot?.night);
  if(embedded){document.body.classList.toggle('recording',recordingNow);paintTabHandle();$('night-toggle').hidden=!recordingNow;showPairedRecording();}
  // The app's floating hike chip shows only over the bare map: not while the menu bar or a pane is open.
  if(embedded){let clear=null;const tell=()=>{const now=document.body.dataset.sheet==='closed'&&!document.body.classList.contains('tabs-open');if(now!==clear){clear=now;native({type:'mapClear',clear:now});}};
    new MutationObserver(tell).observe(document.body,{attributes:true,attributeFilter:['class','data-sheet']});tell();}
  window.addEventListener('recordingchange',e=>{if(embedded&&'phone' in e.detail){phoneRecording=e.detail.phone;watchRecording=e.detail.watch;returnLeg=e.detail.returnLeg;showPairedRecording();updateNav();}
    recordingNow=!!e.detail.active||phoneRecording||!!watchRecording;document.body.classList.toggle('recording',recordingNow);paintTabHandle();$('night-toggle').hidden=!recordingNow;
    if(!recordingNow&&document.body.classList.contains('night')){setNight(false);toast('Recording ended. Night mode off.');}});
  // Inside the iPhone app the hike records natively: the app sends recordingchange, and nightchange when night mode is
  // switched on its Record screen, so the map and the app stay in step.
  window.addEventListener('nightchange',e=>setNight(!!e.detail.on));

  // ---- Hybrid blend: how much topo shows over the satellite photo (remembered on this device) ----
  const blendInput=$('hybrid-blend'),blendKey='route-crafter-hybrid-blend';
  const applyBlend=v=>{document.body.style.setProperty('--hybrid-topo',String(1-v/100));blendInput.value=v;blendInput.setAttribute('aria-valuetext',`${100-v}% topo, ${v}% satellite`);window.dispatchEvent(new CustomEvent('hybridblend'));};
  try{applyBlend(Number(localStorage.getItem(blendKey))||50);}catch{applyBlend(50);}
  blendInput.addEventListener('input',()=>{applyBlend(Number(blendInput.value));try{localStorage.setItem(blendKey,blendInput.value);}catch{}});
  const syncBlendRow=()=>{$('blend-row').hidden=document.querySelector('[data-layer].selected')?.dataset.layer!=='hybrid';};
  picker.addEventListener('click',()=>setTimeout(syncBlendRow,0));window.addEventListener('mapschange',syncBlendRow);syncBlendRow();

  // ---- Settings: units ----
  // Auto follows the device (in the iPhone app: the iPhone's measurement system, also used on the lock screen).
  const syncUnits=()=>document.querySelectorAll('[data-units]').forEach(b=>{const on=b.dataset.units===unitsChoice();b.classList.toggle('selected',on);b.setAttribute('aria-checked',String(on));});
  document.querySelectorAll('[data-units]').forEach(b=>b.onclick=()=>{setUnits(b.dataset.units);syncUnits();});
  if(embedded)document.querySelectorAll('[data-units="device"]').forEach(b=>{b.textContent='iPhone';b.title='Same as this iPhone';});
  syncUnits();window.addEventListener('unitschoicechange',syncUnits);
  window.addEventListener('unitschange',()=>{if(page==='detail'&&detailItem&&detailItem.activity!=='whatsnew'){if(detailItem.activity==='poi')detailItem.draw();else if(detailItem.activity==='markups')renderWaypoint(detailItem.item);else renderDetail(detailItem.item,detailItem.activity,false);}updateNav();});
  // Suggestions came or were decided while one of your routes' pages is open: its note follows.
  // Only when that route's own activity changed (the page keeps its scroll otherwise).
  let shownActivity='';window.addEventListener('activitychange',()=>{if(page==='detail'&&detailItem)paintChip(detailItem.item,detailItem.activity);if(page!=='detail'||!detailItem||detailItem.activity||detailItem.item.sharedBy)return;
    const now=JSON.stringify(ctx.getActivity?.(detailItem.item.id)||null);if(now===shownActivity)return;shownActivity=now;renderDetail(detailItem.item,false);});
  window.addEventListener('open-detail',e=>{shownActivity=JSON.stringify(ctx.getActivity?.(e.detail?.item?.id)||null);});

  // ---- Detail sheet: summary, elevation profile and actions for a route or track ----
  const profiles=new Map();let detailItem=null;
  // The profile cursor's place on the route: a dot that follows the chart, kept in the part of the map the panel leaves visible.
  function clearProfileDot(){if(!clearProfileDot.dot)return;clearProfileDot.dot.remove();clearProfileDot.dot=null;window.dispatchEvent(new CustomEvent('profilecursor',{detail:null}));}
  window.addEventListener('profilecursor',e=>{if(!e.detail)return;const ll=L.latLng(e.detail.lat,e.detail.lng);
    if(!clearProfileDot.dot)clearProfileDot.dot=L.circleMarker(ll,{radius:7,className:'profile-dot',interactive:false,color:'#ffffff',fillColor:document.body.classList.contains('night')?'#ff3b2a':'#e2321f',fillOpacity:1,opacity:1,weight:3,pane:map.getPane('profile-dot')?'profile-dot':(map.createPane('profile-dot').style.zIndex=640,'profile-dot')}).addTo(map);else clearProfileDot.dot.setLatLng(ll);
    if(document.body.classList.contains('is-3d'))return;
    const size=map.getSize(),pt=map.latLngToContainerPoint(ll),sheet=state==='closed'?0:desktop.matches?0:state==='full'?size.y:(parseFloat(document.body.style.getPropertyValue('--sheet-visible'))||0),leftEdge=desktop.matches&&state!=='closed'?panelRight()+6:0;
    if(pt.x<leftEdge+40||pt.x>size.x-40||pt.y<80||pt.y>size.y-sheet-30)map.panTo(aboveSheet(ll),{animate:true,duration:.25});});
  // Preview the selected item on the map, fitted into the space above the sheet.
  const preview=L.layerGroup().addTo(map);
  let previewToken=null;
  // Any crossings still on their way for the old preview are dropped (previewToken), so nothing reappears.
  function clearPreview(){trimMode(false);previewToken=null;tools.setOverlay3D('trim',null);preview.clearLayers();coverBridges(map,'preview',[]);window.dispatchEvent(new CustomEvent('preview-cleared'));}
  function showPreview(item,activity,fit=true){previewToken=null;tools.setOverlay3D('trim',null);
    if(!item.points?.length){clearPreview();return;}
    preview.clearLayers();
    const ll=item.points.map(p=>[p.lat,p.lng]),{color,casing}=activity?{color:'#c06942',casing:'#ffffff'}:routeStyle(item,null,item);
    // A paused track is drawn as separate segments, never joined across the pause.
    const lines=activity?trackSegments(item.points,item.pauses).map(s=>smoothTrack(s).map(p=>[p.lat,p.lng])):ll;
    // A planned route is drawn with direction chevrons, and where it passes the same ground twice each pass is its own
    // thin lane (to the right of its direction), as in the editor. Redrawn if crossings reshape the line.
    const lanes=[],drawRoute=pts=>{lanes.splice(0).forEach(l=>l.remove());for(const [a,b,shared] of laneRuns(pts.map(([lat,lng])=>({lat,lng}))))lanes.push(L.polyline(pts.slice(a,b+1),shared?{color,weight:6,offset:4,arrowSize:.75,arrows:true,interactive:false}:{color,weight:10,arrows:true,interactive:false}).addTo(preview));};
    const mainLines=[L.polyline(lines,{color:casing,weight:15,opacity:.85,interactive:false}).addTo(preview)];
    if(activity)mainLines.push(L.polyline(lines,{color,weight:5,interactive:false}).addTo(preview));else drawRoute(lines);
    // Planned together: everyone's lines are part of the route, shown with it in its color.
    const extra=activity?[]:routeLines(item).map(l=>l.map(p=>[p.lat,p.lng]));
    for(const l of extra){L.polyline(l,{color:casing,weight:15,opacity:.85,interactive:false}).addTo(preview);L.polyline(l,{color,weight:10,arrows:true,interactive:false}).addTo(preview);}
    const extra3D=extra.map(l=>l.map(([lat,lng])=>[lng,lat]));
    // Filled-in ("assumed") stretches: the same line, dotted with white, so they read as a guess.
    if(activity)for(const l of assumedLines(item))L.polyline(l.map(p=>[p.lat,p.lng]),{color:'#ffffff',weight:3,dashArray:'1 8',interactive:false}).addTo(preview);
    // The same line in the 3D view (which no longer closes to show it).
    const view3D={lines:[...(activity?lines:[lines]).map(l=>l.map(([lat,lng])=>[lng,lat])),...extra3D],assumed:activity?assumedLines(item).map(l=>l.map(p=>[p.lng,p.lat])):[],color,item,activity,key:`${activity?'a':'r'}:${item.id}:${item.updatedAt||item.points.length}`};
    tools.setViewed3D(view3D,fit);
    // Where it passes under a road or railway (or through an underpass), it is drawn as going under, not over the top.
    const token=previewToken=Symbol();(activity?crossingsOfSegments(trackSegments(item.points,item.pauses)):crossingsOf(item.points)).then(c=>{if(token!==previewToken)return;// Bridges over the line on the vector maps are drawn by the map over it (coverBridges); only the rest get dots.
      const covered=coverBridges(map,'preview',c.list),rest=covered?{...c,list:c.list.filter(x=>!coveredUnder(x))}:c,paths=underPaths(rest),decks=deckPaths(rest);
      // GPS drifted beside an underpass or tunnel: the line is redrawn through it.
      if(c.list.some(x=>x.swap)){const fixed=throughPassages(activity?lines:[lines],c);mainLines.forEach((l,i)=>l.setLatLngs(activity?fixed:fixed[0]));if(!activity)drawRoute(fixed[0]);view3D.lines=[...fixed.map(l=>l.map(([lat,lng])=>[lng,lat])),...extra3D];}
      if(paths.length)drawUnder(preview,paths,decks);tools.setViewed3D({...view3D,under:paths.map(p=>p.map(([lat,lng])=>[lng,lat])),decks:decks.map(p=>p.map(([lat,lng])=>[lng,lat]))});});
    L.marker(ll[0],{interactive:false,keyboard:false,icon:L.divIcon({className:'start-flag',html:'Start',iconSize:null,iconAnchor:[0,26]})}).addTo(preview);
    window.dispatchEvent(new CustomEvent('preview-shown',{detail:{item,activity}}));
    (item.checkpoints||[]).forEach((c,i)=>L.marker([c.lat,c.lng],{keyboard:false,icon:L.divIcon({className:'checkpoint-marker',html:`<span>${i+1}</span>`,iconSize:[25,25],iconAnchor:[12,25]})}).bindTooltip(Object.assign(document.createElement('span'),{textContent:c.name})).addTo(preview));
    const bottom=desktop.matches?40:Math.round(innerHeight*.58)+20,left=desktop.matches?440:30;
    // In 3D the 3D view fits the line itself (and moves the hidden 2D map); fitting both makes the two cameras chase each other.
    window.dispatchEvent(new Event('map-focus'));
    if(fit&&!document.body.classList.contains('is-3d'))map.fitBounds(L.latLngBounds([...ll,...extra.flat()]),{paddingTopLeft:[left,90],paddingBottomRight:[30,bottom],maxZoom:16,animate:fit.animate});
  }
  window.addEventListener('tabchange',e=>{if(e.detail!=='detail')clearPreview();});
  // The page is titled by the item's own name (the header), not "Route" / "Recorded track".
  // The header is the item's name, and for your own routes and hikes it is editable in place: Enter or leaving the field
  // saves (with the version you opened, so an edit made elsewhere is reported, not overwritten); Escape cancels.
  function detailTitle(item,activity){
    if(activity==='poi'||item.sharedBy){title.textContent=item.name;return;}
    const input=el('input',{className:'title-input',value:item.name,maxLength:120,spellcheck:false,enterKeyHint:'done'});input.setAttribute('aria-label',(activity?'Hike':'Route')+' name');input.title='Rename';
    let saving=false;
    const save=async()=>{const name=input.value.trim();if(saving)return;if(!name||name===item.name){input.value=item.name;return;}
      // A route never saved has no server copy: rename the one in the editor (✓ or autosave stores it).
      if(!activity&&(!item.id||!item.updatedAt)){item.name=name;window.dispatchEvent(new CustomEvent('item-renamed',{detail:{id:item.id,activity:false,name,local:true}}));return;}
      saving=true;input.disabled=true;const baseUpdatedAt=item.updatedAt;
      // The save is done once the PUT answers: a library refresh that then fails (signal lost) is not a failed save.
      try{const saved=await ctx.api((activity?'activities/':'routes/')+item.id,'PUT',{...item,name,baseUpdatedAt});
        window.dispatchEvent(new CustomEvent('item-renamed',{detail:{id:item.id,activity,name:saved.name,baseUpdatedAt,updatedAt:saved.updatedAt}}));
        await ctx.refresh().catch(()=>{});if(detailItem?.item===item&&page==='detail'){renderDetail(saved,activity);detailTitle(saved,activity);}}
      catch(e){input.value=item.name;toast(e.message);}finally{saving=false;input.disabled=false;}};
    // Enter and Escape belong to the field: the app's own Escape (close the page) must not also fire.
    input.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();e.stopPropagation();input.blur();}else if(e.key==='Escape'){e.preventDefault();e.stopPropagation();input.value=item.name;input.blur();}};
    input.onblur=save;
    title.replaceChildren(input);
  }
  // Where it starts, to read out or paste elsewhere.
  function coordsRow(item){
    const p=item.points?.[0];if(!p)return null;
    const text=`${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`,value=el('b',{textContent:text});
    const copy=el('button',{type:'button',className:'icon copy-icon',ariaLabel:'Copy coordinates, '+text,innerHTML:actionIcon(ICONS.copy)});
    const status=el('span',{className:'sr-only',role:'status'});status.setAttribute('aria-live','polite');
    const row=el('div',{className:'waypoint-fact coordinates'},el('span',{textContent:item.startedAt?'Start':'Coordinates'}),value,copy,status);
    row.onclick=async()=>{
      status.textContent='';
      try{await navigator.clipboard.writeText(text);copy.innerHTML=actionIcon(ICONS.done);status.textContent='Copied';}
      catch{
        copy.innerHTML=actionIcon(ICONS.copy);
        const range=document.createRange();range.selectNodeContents(value);
        const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);
      }
    };
    return row;
  }
  // The map frames the route once the panel has reached its new height, gliding there in one move; framing it first
  // and then sliding the panel made the view jump and the panel jitter.
  function fitWhenSettled(){cancelFit?.();const origin=navigation,doc=ctx.getDoc();
    const go=()=>{if(cancelFit!==cancel)return;cancel();if(origin===navigation&&page==='plan'&&ctx.getDoc()===doc)ctx.fit(undefined,{animate:true});};
    const settled=e=>{if(e.target===sheet)go();},timer=setTimeout(go,360);
    const cancel=cancelFit=()=>{clearTimeout(timer);sheet.removeEventListener('transitionend',settled);cancelFit=null;};sheet.addEventListener('transitionend',settled);}
  // Edit keeps the view you chose (zoomed in where you want to start): the route is framed only when none of it is on screen.
  function fitIfOffscreen(){const b=map.getBounds(),pts=ctx.getDoc()?.points||[];if(!pts.some(p=>b.contains([p.lat,p.lng])))fitWhenSettled();}
  // ---- Offline map for a route, from its page ----
  // Downloads run on even if the page closes; a page opened later shows the same progress.
  // A shared route is keyed by its owner too: two people's routes may carry the same id. Own routes keep their bare id.
  const packKey=item=>item.sharedBy?`shared:${item.sharedBy}:${item.id}`:item.id;
  const offlineSaveFailure=name=>name?`Couldn’t save “${name}” offline`:"Couldn’t save map offline";
  async function saveOffline(item){
    const controller=new AbortController(),key=packKey(item);
    return runRouteDownload(key,item.name,controller,async progress=>{
      const old=(await listPacks()).find(p=>p.routeId===key);
      if(packStatus(old,item.updatedAt)==='complete')return old;
      // On long routes drop satellite, then terrain, to stay within the tile limit.
      const area={route:item.points,buffer:800};let layers=Object.keys(PACK_LAYERS);for(const drop of ['imagery','terrain'])if(packTiles(area,layers).length>MAX_TILES)layers=layers.filter(l=>l!==drop);
      if(packTiles(area,layers).length>MAX_TILES)throw Error('Too long for one offline map. Save it in parts.');
      const est=await navigator.storage?.estimate?.().catch(()=>null);if(!old?.urls?.length&&est&&est.quota-est.usage<estimateBytes(packTiles(area,layers))*1.2)throw Error('Not enough storage on this device for this map.');
      if(layers.length<3)toast(`Saving ${layers.map(l=>PACK_LAYERS[l].label).join(' + ')} only.`);
      return downloadPack({name:old?.name||item.name,area,layers,routeId:key,routeUpdatedAt:item.updatedAt,id:old?.id||'route:'+key,previous:old,notes:old?.notes||''},{signal:controller.signal,progress});});
  }
  async function offlineButton(b,item,ICONS){
    const ring=b.querySelector('.ring'),label=b.querySelector('.label'),C=2*Math.PI*20;
    const icon=d=>{ring.innerHTML=`<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;};
    let revision=0;const key=packKey(item);
    const show=async()=>{const request=++revision;if(!b.isConnected)return;const job=routeDownloads.get(key);
      if(job){b.classList.add('downloading');b.classList.remove('saved');const p=job.pct||0;
        ring.innerHTML=`<svg class="dl-ring" viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="20" class="dl-track"/><circle cx="24" cy="24" r="20" class="dl-bar" stroke-dasharray="${C}" stroke-dashoffset="${C*(1-p)}"/><rect x="19" y="19" width="10" height="10" rx="2" class="dl-stop"/></svg>`;
        label.textContent=`${Math.round(p*100)}%`;b.title=say('Downloading the offline map. Tap to stop.');return;}
      const pack=(await listPacks().catch(()=>[])).find(p=>p.routeId===key&&!p.removed);
      if(request!==revision||!b.isConnected)return;
      b.classList.remove('downloading');const status=packStatus(pack,item.updatedAt);
      if(status==='complete'){b.classList.add('saved');icon(ICONS.done);label.textContent='Offline';b.title=say('Saved for offline use. Tap to see your offline maps.');}
      else{b.classList.remove('saved');icon(ICONS.offline);label.textContent=packAction[status];b.title=say(status==='download'?'Download the map along this route for use with no signal':packAction[status]);}};
    b.onclick=async()=>{const job=routeDownloads.get(key);if(job){if(performance.now()-job.started>=800)job.controller.abort();return;}
      if(b.classList.contains('saved'))return open('offline');
      saveOffline(item).then(pack=>toast(packOutcome(pack)),
        e=>toast(e.name==='AbortError'?'Download stopped.':e instanceof TypeError?offlineSaveFailure(item.name):e.message));};
    // A page reopened while its download runs follows the same progress. The button is mounted after this runs.
    b.dataset.routePack=key;b.addEventListener('pack-refresh',show);requestAnimationFrame(show);}
  window.addEventListener('route-pack-progress',({detail:{id}})=>{
    document.querySelector(`[data-route-pack="${CSS.escape(id)}"]`)?.dispatchEvent(new Event('pack-refresh'));
    if(routeDownloads.has(id))paintJob(id);else paintNews();
  });
  window.addEventListener('packschange',()=>document.querySelector('[data-route-pack]')?.dispatchEvent(new Event('pack-refresh')));
  // ---- Sending a route from a computer to a phone, which saves it for offline use when the app next opens there ----
  function sendButton(b,item){
    return deviceMenu(b,{api:ctx.api,toast,title:'Save this route offline on your phone',
      status:d=>{const s=d.sends.find(x=>x.route===item.id);return s?.done?'Saved offline · click to send again':s?'Waiting for the app to open':null;},
      send:async d=>{await ctx.api(`devices/${d.id}/send`,'POST',{route:item.id});return `Sent to your ${d.name}`;}});}
  // In the iPhone app: routes sent from a computer are saved offline whenever the app opens or comes back to the front.
  if(/RouteCrafterApp\//.test(navigator.userAgent)){
    // The app's own id for this phone (stable across reinstalls and server addresses); the planner's older stored id is
    // handed over once, so the server folds that entry into this one.
    let id=deviceId(),replaces=null;try{const kept=localStorage.getItem(DEVICE_KEY);if(window.plannerBoot?.deviceId&&kept&&kept!==id)replaces=kept;localStorage.setItem(DEVICE_KEY,id);}catch{}
    // A route already saved since its last edit is not downloaded again. A failure is told once per launch and retried
    // the next time the app opens or reconnects.
    let syncing=false;const told=new Set(),done=(route,sent)=>ctx.api(`devices/${id}/done`,'POST',{route,sent}).catch(()=>{});
    const fail=(route,text)=>{if(!told.has(route)){told.add(route);toast(text);}};
    const sync=async()=>{if(!id||syncing||navigator.onLine===false)return;syncing=true;
      try{const {pending}=await ctx.api('devices','POST',{id,name:/iPad/.test(navigator.userAgent)?'iPad':'iPhone',...(replaces?{replaces}:{})});replaces=null;let saved=false;
        for(const {route,area,sent} of pending){if(routeDownloads.has(route))continue;
          // A map area on its own: saved under the id it was sent with, once.
          if(area){const old=(await listPacks().catch(()=>[])).find(p=>p.id===route);
            if(packStatus(old)!=='complete'){let pack;
              try{pack=await runRouteDownload(route,area.name,new AbortController(),progress=>downloadPack({name:area.name,area:{bounds:area.bounds},layers:area.layers,id:route,previous:old},{progress}));}catch{fail(route,offlineSaveFailure(area.name));continue;}
              if(packStatus(pack)!=='complete'){fail(route,`${pack.failed}/${pack.tiles} tiles missing. Will retry.`);continue;}
              toast(packOutcome(pack));}
            await done(route,sent);continue;}
          let item;try{item=await ctx.api('routes/'+route);}catch(e){if(e.status===404)await done(route,sent);continue;}
          const old=(await listPacks().catch(()=>[])).find(p=>p.routeId===route);
          if(packStatus(old,item.updatedAt)!=='complete'){
            let pack;
            try{pack=await saveOffline(item);}catch{fail(route,offlineSaveFailure(item.name));continue;}
            if(packStatus(pack)!=='complete'){fail(route,`${pack.failed}/${pack.tiles} tiles missing. Will retry.`);continue;}
            markNew(route,'sent');
            toast(packOutcome(pack));saved=true;}
          await done(route,sent);}
        // The route itself joins the library kept on the phone, so it opens with no signal too.
        if(saved)await ctx.refresh().catch(()=>{});}
      catch{}finally{syncing=false;}};
    setTimeout(sync,1500);document.addEventListener('visibilitychange',()=>{if(!document.hidden)sync();});window.addEventListener('online',sync);
  }
  // The top row's chip: a route planned together (shared for editing or suggesting, or yours shared), or just shared.
  function paintChip(item,activity){const chip=$('detail-chip'),shared=!!item.sharedBy,together=!activity&&(shared?item.canEdit||item.canSuggest:!!ctx.isShared?.(item.id)),label=together?'Live · shared':shared?'Shared':'';
    // Just a people icon (the green dot when planned live together); the words are for VoiceOver and the tooltip.
    chip.hidden=!label;chip.innerHTML=label?'<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><circle cx="9" cy="8" r="3.6"/><path d="M2 19.5c0-3.9 3.1-6.5 7-6.5s7 2.6 7 6.5z"/><circle cx="16.8" cy="9" r="2.9" opacity=".6"/><path d="M17.5 19.5h4.5c0-3.2-2.2-5.4-5.2-5.6 1.4 1.4 2.4 3.4 2.4 5.6z" opacity=".6" transform="translate(-1.7 0)"/></svg>':'';
    chip.setAttribute('aria-label',label);chip.title=label;chip.setAttribute('role','img');chip.classList.toggle('live',together);}
  // Route, hike and bookmark detail panes share the same action bar.
  const ICONS={track:'<circle cx="6" cy="18" r="2"/><path d="M8 18h5a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h4"/><path d="M16 3.5v5l4-2.5z" fill="currentColor"/>',play:'<path d="M8 5.5v13l10-6.5z"/>',trim:'<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M8 7.5 20 17M8 16.5 20 7"/>',edit:'<path d="M15 4.5a2.1 2.1 0 0 1 3 3L8 17.5 4 19l1.5-4z"/><path d="M13.5 6l3 3"/>',
    share:'<circle cx="17" cy="5" r="2.5"/><circle cx="7" cy="12" r="2.5"/><circle cx="17" cy="19" r="2.5"/><path d="m9.2 10.8 5.6-3.4M9.2 13.2l5.6 3.4"/>',gpx:'<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M5 19h14"/>',
    copy:'<rect x="8" y="8" width="11" height="11" rx="2"/><path d="M5 15V6a1 1 0 0 1 1-1h9"/>',delete:'<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
    map:'<path d="M9 4 3.5 6v14L9 18l6 2 5.5-2V4L15 6z"/><path d="M9 4v14M15 6v14"/>',offline:'<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M5 19h14"/>',done:'<path d="M5 12.5l4.5 4.5L19 7.5"/>',save:'<path d="M5 4h11l3 3v13H5z"/><path d="M8 4v5h7V4M8 20v-6h8v6"/>',more:'<circle cx="6" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="18" cy="12" r="1.4" fill="currentColor"/>',directions:'<path d="m12 2 10 10-10 10L2 12zM8 15v-4h8m-3-3 3 3-3 3"/>',phone:PHONE};
  const roundAction=(label,icon,fn,{primary=false,danger=false}={})=>{const b=el('button',{className:'round-action'+(primary?' primary':'')+(danger?' danger':''),title:label,onclick:fn});b.type='button';
    b.innerHTML=`<span class="ring">${actionIcon(ICONS[icon])}</span><span class="label"></span>`;b.querySelector('.label').textContent=label;return b;};
  document.addEventListener('pointerdown',e=>{
    const menu=document.querySelector('.detail-actions > .detail-more:not([hidden])');
    if(menu&&!menu.parentElement.contains(e.target)){
      menu.hidden=true;
      menu.previousElementSibling.setAttribute('aria-expanded','false');
    }
  },true);
  function detailActions(list){
    const actions=el('div',{className:'detail-actions'});
    const shown=list.length>4||list.some(a=>a.danger)?list.filter(a=>!a.danger).slice(0,3):list;
    const more=list.filter(a=>!shown.includes(a));
    function bindAction(b,a){
      if(!a.reason)return;
      const paint=()=>{const reason=a.reason();availability(b,reason,a.label);b.classList.toggle('primary',!!a.primary&&!reason);};
      if(a.icon==='track'){b.dataset.trackAction='';b.addEventListener('track-state',paint);}
      paint();
    }
    for(const a of shown){const b=roundAction(a.label,a.icon,a.fn,a),extra=a.setup?.(b);bindAction(b,a);actions.append(b);if(extra instanceof Node)actions.append(extra);}
    if(more.length){
      const menu=el('div',{className:'more-menu detail-more',role:'menu',hidden:true});
      for(const a of more){const b=el('button',{type:'button',role:'menuitem',className:a.danger?'danger':'',onclick:e=>{menu.hidden=true;toggle.setAttribute('aria-expanded','false');a.fn(e);}});
        b.innerHTML=`<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[a.icon]}</svg><span></span>`;b.querySelector('span').textContent=a.label;bindAction(b,a);menu.append(b);}
      const toggle=roundAction('More','more',()=>{menu.hidden=!menu.hidden;toggle.setAttribute('aria-expanded',String(!menu.hidden));});
      toggle.setAttribute('aria-haspopup','menu');toggle.setAttribute('aria-expanded','false');
      actions.append(toggle,menu);
    }
    return actions;
  }
  function renderDetail(item,activity,fit=true){
    trimMode(false);// a redrawn hike has no trim controls
    if(page==='detail')detailTitle(item,activity);
    if(pb.item&&pb.item!==item)stopPlayback();
    clearProfileDot();
    const permitsOpen=detailItem?.item===item&&$('detail-permits')?.querySelector('.permits')?.open;
    detailItem={item,activity};sheet.dataset.detail=activity?'hike':'route';// a recorded hike's pane has its own accent (style.css)
    const origin=navigation,target=$('detail-body');
    const draft=!activity&&!item.sharedBy&&(item.draft||!item.updatedAt),date=new Date(activity?item.startedAt:item.updatedAt),paused=activity&&pausedMs(item)>0;
    // Stat tiles (label over a large value with an icon): Distance across, then pairs. Values filled in later by the
    // elevation profile keep their ids on an inner span, so the icon stays.
    const TILE_ICONS={distance:'<path d="M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4"/>',up:'<path d="M7 17 17 7M9 7h8v8"/>',down:'<path d="M7 7l10 10M17 9v8H9"/>',time:'<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
      speed:'<path d="M4.5 16a8 8 0 1 1 15 0"/><path d="m12 13 3.5-4"/>',peak:'<path d="m3 19 6.5-11 4 6.5 2.5-3.5L21 19z"/>'};
    const tile=(label,icon,value,id,wide)=>el('div',{className:'tile'+(wide?' wide':'')},el('span',{textContent:label}),
      el('strong',{},el('span',{id:id||'',textContent:value})));
    const tiles=el('div',{className:'stat-tiles'});
    const addTile=(label,icon,value,id,wide)=>{const t=tile(label,icon,value,id,wide);const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('width','20');svg.setAttribute('height','20');svg.setAttribute('fill','none');svg.setAttribute('stroke','currentColor');svg.setAttribute('stroke-width','2');svg.setAttribute('stroke-linecap','round');svg.setAttribute('stroke-linejoin','round');svg.setAttribute('aria-hidden','true');svg.innerHTML=TILE_ICONS[icon];t.querySelector('strong').prepend(svg);tiles.append(t);};
    // Average speed uses moving time: elapsed time minus Pause/Resume intervals.
    const hours=(Date.parse(item.endedAt)-Date.parse(item.startedAt)-(activity?pausedMs(item):0))/3600000;
    const detailMetres=activity?trackDistance(item.points,item.pauses):item.distance;
    if(Number.isFinite(detailMetres))addTile('Distance','distance',formatDistance(detailMetres),null,true);
    addTile('Climb','up','…','detail-gain');addTile('Descent','down','…','detail-loss');
    if(activity){
      if(hours>0){
        addTile(paused?'Moving time':'Total time','time',elapsed(item),'detail-time');
        if(Number.isFinite(item.distance)){
          const metric=units()==='metric',speed=detailMetres/(metric?1000:1609.344)/hours;
          addTile('Avg speed','speed',speed.toFixed(1)+(metric?' km/h':' mph'));
        }
      }
      addTile('High point','peak','…','detail-high',true);}
    else{addTile('Est. time','time','…','detail-time');addTile('High point','peak','…','detail-high');}
    // Until the elevation arrives: a placeholder the size of the chart (and of each figure below), so nothing jumps.
    const chart=el('div',{className:'profile',id:'detail-profile'},el('div',{className:'skeleton skeleton-chart','aria-label':'Loading elevation profile…',role:'img'}));
    const shared=!!item.sharedBy;
    paintChip(item,activity);
    // A draft (never saved) can be saved or discarded; it has no server copy to share or delete.
    // The most-used actions in order; past four, the first three stay in view and the rest go under ⋯ More.
    const list=[];const add=(label,icon,fn,o={})=>list.push({label,icon,fn,...o});
    const pointReason=()=>item.points.length<2?'Add two route points first.':'';
    const trackReason=()=>pointReason()||recordingLockReason();
    const navigate=copy=>async()=>{if(trackReason())return;if(await ctx.openItem(copy?ownCopy(item):item,false)){ctx.setFreeHike(false);open('activities',{track:true});setFollow(true);}};
    // On a computer there is no hike to record: a route's main action shows it on the map instead.
    const desk=noRecording();
    if(activity){add('Map','map',()=>ctx.openItem(item,true),{primary:true});if(playable(item.points))add('Play','play',()=>{window.dispatchEvent(new CustomEvent('need-2d'));startPlayback(item);});
      // A hike walked once can be saved offline to walk again, and kept as a route to plan from or navigate.
      if(!desk)add('Download','offline',()=>{},{setup:b=>offlineButton(b,item,ICONS)});
      add('Save as route','save',e=>createOnce(e.currentTarget,'route',item,id=>saveAsRoute(item,id)));}
    // Someone else's route: navigate a local copy; it is saved to your library only if you choose to.
    else if(desk)add('Map','map',()=>{setState('closed');if(!document.body.classList.contains('is-3d'))ctx.fit(item.points);},{primary:true});
    else add('Track','track',navigate(shared),{primary:true,reason:trackReason});
    // Save the map along this route for use with no signal; the icon becomes a ring that fills as it downloads.
    // On a computer the map is sent to a phone to save there instead.
    if(!activity&&!draft&&!shared&&desk)add('To phone','phone',()=>{},{setup:b=>sendButton(b,item)});
    else if(!activity&&!draft)add('Download','offline',()=>{},{setup:b=>offlineButton(b,item,ICONS)});
    // A route shared with you for editing opens in the editor at its latest version; Save writes to the owner's route.
    if(shared&&(item.canEdit||item.canSuggest)&&!activity)add(item.canEdit?'Edit':'Suggest','edit',async()=>{try{const fresh=await ctx.api('collab/'+item.grantId);
      if(await ctx.openItem(fresh,false,{fit:false})){open('plan');setState('peek');fitIfOffscreen();}}catch(e){toast(e.status===404?'Route editing access ended.':e.message);}});
    if(shared){add('Save copy','copy',e=>createOnce(e.currentTarget,'copy',item,id=>saveCopy(item,activity,id)));if(activity&&!desk)add('Track','track',navigate(true),{reason:trackReason});}
    else if(draft){add('Save','save',async()=>{if(await ctx.openItem(item,false,{fit:false})){open('plan');setState('peek');document.getElementById('save')?.click();}},{});add('Edit','edit',async()=>{if(await ctx.openItem(item,false,{fit:false})){open('plan');setState('peek');fitIfOffscreen();}});}
    else{if(!activity)add('Edit','edit',async()=>{if(await ctx.openItem(item,false,{fit:false})){open('plan');setState('peek');fitIfOffscreen();}});add('Share','share',()=>sharePanel(item,activity));
      if(activity&&item.points.length>2)add('Trim','trim',()=>trimPanel(item));}
    add('GPX','gpx',()=>{if(!pointReason())ctx.exportGPX(item);},{reason:pointReason});
    if(!shared)add(draft?'Discard draft':'Delete','delete',async()=>{if(await ctx.deleteItem(item,activity)&&currentDetail(item,origin))open('routes');},{danger:true});
    const actions=detailActions(list);
    for(const v of tiles.querySelectorAll('#detail-gain,#detail-loss,#detail-high,#detail-time'))if(v.textContent==='…')v.replaceChildren(el('span',{className:'skeleton skeleton-text','aria-hidden':'true'}),el('span',{className:'sr-only',textContent:'Loading'}));
    target.replaceChildren(...[
      el('p',{className:'detail-date',textContent:draft?(item.updatedAt?`Draft · saved automatically ${date.toLocaleString([], {dateStyle:'medium',timeStyle:'short'})}`:'Not saved yet'):date.toLocaleString([], {dateStyle:'medium',timeStyle:'short'})+(activity?(item.elevationSource==='barometer'?' · Barometric elevation':' · Terrain elevation'):'')+(item.outAndBack?' · Out & back':'')+(item.folder?` · ${item.folder}`:'')}),
      activity&&!shared?el('p',{id:'detail-companions',className:'helper',hidden:true}):null,
      // Your route with suggestions waiting: who, how many, and straight to reviewing them.
      !shared&&!activity&&ctx.getActivity?.(item.id)?(()=>{const a=ctx.getActivity(item.id),review=el('button',{type:'button',className:'primary',textContent:'Review'}),c=a.people[0]?.color;review.onclick=()=>window.dispatchEvent(new CustomEvent('edit-route',{detail:{item}}));
        const n=el('span',{className:'activity-chip',textContent:String(a.count)});if(/^#[0-9a-f]{6}$/i.test(c||''))n.style.setProperty('--person',c);return el('p',{className:'activity-note'},n,' ',a.people.map(p=>`${p.name} suggested ${p.count} change${p.count>1?'s':''}`).join(', '),' ',review);})():null,
      shared?el('p',{className:'shared-by',textContent:`Shared with you by ${item.sharedByName||item.sharedBy}. ${item.canEdit&&!activity?'You can edit it; they keep delete and sharing.':item.canSuggest&&!activity?'You can suggest changes; they accept or decline each.':'Read-only.'}`}):null,
      // Who changed it: a placeholder line where a list is coming (a route shared, or changed by someone else).
      !activity?(()=>{const me=ctx.getLogin?.()||'',likely=!draft&&!!(shared?item.editedBy&&item.editedBy!==item.sharedBy:me&&item.editedBy&&item.editedBy!==me),p=el('p',{id:'detail-edited',className:'helper',hidden:!likely});if(likely)p.append(el('span',{className:'skeleton skeleton-text wide','aria-hidden':'true'}),el('span',{className:'sr-only',textContent:'Loading who changed it'}));return p;})():null,
      // The elevation chart comes first under the title; the actions are last and stay pinned to the pane's bottom.
      chart,tiles,coordsRow(item),!activity&&item.points?.length>1?el('div',{id:'detail-permits'}):null,activity&&!shared?historyList(item):null,activity&&!shared?el('section',{id:'detail-group',hidden:true}):null,el('div',{id:'detail-trim'}),
      // Who it is shared with: a placeholder while that list loads, for a route you share.
      el('div',{id:'detail-sharing'},...(!shared&&!activity&&ctx.isShared?.(item.id)?[el('div',{className:'skeleton skeleton-row','aria-hidden':'true'}),el('div',{className:'skeleton skeleton-row','aria-hidden':'true'}),el('span',{className:'sr-only',textContent:'Loading who it is shared with'})]:[])),
      item.notes?el('p',{className:'detail-notes',textContent:item.notes}):null].filter(Boolean));
    if(paused)target.append(el('p',{className:'helper',textContent:`Elapsed ${elapsed(item,false)}, including ${duration(pausedMs(item))} paused in ${item.pauses.length} pause${item.pauses.length===1?'':'s'}.`}));
    if(activity&&item.source)target.append(el('p',{className:'helper',textContent:`Recorded with ${{healthkit:'Apple Health',ios:'the iPhone app',browser:'a browser',import:'a GPX import'}[item.source]||item.source}.`}));
    target.append(actions);
    if(!activity&&item.points?.length>1){showPermits(item,permitsOpen);showWater(item);}
    loadProfile(item);showPreview(item,activity,fit);if(!shared)showGrants(item,activity);if(!activity&&!draft)showEdited(item);
    if(activity&&!shared&&hasAutomaticName(item.name))suggestHikeName(item);
    if(activity){showAssumed(item,shared);if(!shared)showWatchTwin(item);}
    if(activity&&Date.now()-Date.parse(item.endedAt)<6*3600000)finishWeather(item);
  }
  let waterRequest=0,lastWater;
  window.addEventListener('waterchoices',()=>{
    if(page==='detail'&&detailItem&&!detailItem.activity&&detailItem.item.points?.length>1)showWater(detailItem.item);
  });
  async function showWater(item,retry=true){
    const request=++waterRequest;
    $('detail-water')?.remove();
    if(!$('water-toggle')?.checked)return;
    const sources=waterSources([...document.querySelectorAll('[data-water-source]:checked')].map(p=>p.dataset.waterSource));
    if(!sources.length)return;
    const key=geometryKey(item.points)+'@'+sources.join(',');
    let r;
    try{
      if(lastWater?.key!==key||lastWater.until<=Date.now()){
        const points=item.points.map(({lat,lng})=>({lat,lng}));
        lastWater={key,until:Date.now()+15*60000,result:ctx.api('water-along','POST',{points,sources:sources.join(',')})};
      }
      r=await lastWater.result;
      if(r.partial||sources.includes('flow')){if(lastWater?.key===key)lastWater=null;}
    }catch{if(lastWater?.key===key)lastWater=null;}
    if(detailItem?.item!==item||page!=='detail'||request!==waterRequest)return;
    if(retry&&r?.flowPending)setTimeout(()=>{
      if(request===waterRequest&&detailItem?.item===item&&page==='detail')showWater(item,false);
    },4100);
    const box=el('div',{id:'detail-water',className:'detail-water'},el('h3',{className:'group-title',textContent:'Water on this route'}));
    if(!r||r.tooLarge){
      box.append(el('p',{className:'helper',textContent:r?.tooLarge?'This route is too large to check the selected water sources.':'Water lookup unavailable.'}));
    }else{
      if(sources.some(s=>s!=='flow')){
        const gap=longestDryStretch(r.total??distance(item.points),r.sources);
        box.append(el('p',{className:'water-stretch',textContent:gap===null?'No sure water on this route. Carry all you need.':
          'Longest stretch without sure water: '+formatDistance(gap)}));
      }
      if(r.partial)box.append(el('p',{className:'helper',textContent:'Some areas could not be checked.'}));
      const rows=[...r.sources].sort((a,b)=>a.along-b.along);
      if(rows.length){
        const list=el('ul',{className:'water-along'});
        for(const w of rows.slice(0,20)){
          const icon=el('span',{className:'water-route-icon',ariaHidden:'true'});
          icon.innerHTML=waterSymbol(w);
          const detail=w.kind==='gauge'?' · gauge':w.sure?' · sure water':w.seasonal?' · seasonal':' · may be dry';
          list.append(el('li',{},icon,el('button',{type:'button',className:'linkish',textContent:w.kind==='gauge'?gaugeReading(w):waterName(w),
            onclick:()=>ctx.fit([w],{animate:true,scene:scene3D()})}),el('small',{textContent:formatDistance(w.along)+' in'+detail})));
        }
        box.append(list);
        if(rows.some(w=>w.kind!=='gauge'))box.append(el('p',{className:'helper',textContent:'May be dry or off. Check before relying on it.'}));
        if(rows.some(w=>w.kind==='gauge'))box.append(el('p',{className:'helper',textContent:'Live reading. Creeks can still be unsafe to cross.'}));
      }
    }
    const actions=$('detail-body').querySelector('.detail-actions');actions?actions.before(box):$('detail-body').append(box);
  }
  // The route's permits (public/permits.js): the same accordion as in the editor. On a route you can change, the trip
  // length, entry date and entrance are set here too, saved at once (with the version check renames use).
  async function showPermits(item,open){const box=$('detail-permits');if(!box)return;const trip=tripOf(item,distance(item.points));
    const editable=!item.sharedBy||item.canEdit;let saving=false;
    const onChange=editable?async(field,v)=>{if(saving||item[field]===v||(!v&&!(field in item)))return;saving=true;
      const next={...item};if(v)next[field]=v;else delete next[field];
      try{const saved=await ctx.api('routes/'+item.id,'PUT',{...next,baseUpdatedAt:item.updatedAt});
        for(const k of Object.keys(item))if(!(k in saved))delete item[k];Object.assign(item,saved);
        if(detailItem?.item===item)showPermits(item,true);}
      catch(e){toast(e.conflict?'This route changed meanwhile. Reopen it to see the latest.':e.message);}
      finally{saving=false;}}:null;
    const paint=st=>{if(detailItem?.item===item)box.replaceChildren(permitsAccordion(st,{formatLength,open:box.firstElementChild?.open??open,trip,route:item,api:ctx.api,onChange}));};
    paint({loading:true,items:[]});
    try{const r=await ctx.api('permit-check','POST',permitQuery(item,permitPoints(item.points,item.outAndBack),trip));
      paint(r);}catch{paint({failed:true,items:[]});}}
  // The other hikes of this trail (same planned route, or the same start, finish and length), newest first.
  function historyList(item){const group=ctx.hikeGroup?.(item.id);if(!(group?.length>1))return null;
    return el('section',{className:'hike-history-list'},el('h3',{textContent:`Hiked ${group.length} times`}),...group.map(h=>{const at=new Date(h.startedAt||h.endedAt).toLocaleString([],{dateStyle:'medium',timeStyle:'short'}),info=formatDistance(h.distance||0)+(h.id===item.id?' · this hike':'');
      return h.id===item.id?el('div',{className:'history-row current'},el('b',{textContent:at}),el('small',{textContent:info})):el('button',{type:'button',className:'history-row',onclick:()=>window.dispatchEvent(new CustomEvent('open-detail',{detail:{item:h,activity:true}}))},el('b',{textContent:at}),el('small',{textContent:info}),el('span',{className:'set-chev',ariaHidden:'true',textContent:'›'}));}));}
  const ASSUMED_FROM={outAndBack:'this hike’s other pass (out & back)',route:'the planned route',history:'an earlier hike',trails:'the trail network',straight:'a straight line'};
  const hhmm=t=>new Date(t).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'});
  // Filled-in stretches are explained, and pauses that look like a forgotten Resume offer to fill the gap: a preview is
  // drawn first (dotted), and only Keep saves it.
  let activeFill=null;const blipping=new Set();
  function showAssumed(item,shared){
    const body=$('detail-body'),filled=item.assumed||[];
    if(filled.length)body.querySelector('.stat-tiles')?.after(el('p',{className:'helper assumed-note'},`Dotted: ${filled.length===1?'a stretch':filled.length+' stretches'} filled in from ${[...new Set(filled.map(r=>ASSUMED_FROM[r.source]||r.source))].join(', ')} — assumed, not recorded.`));
    if(shared)return;
    // A Watch or Health hike's brief GPS drop-outs are filled in quietly (older hikes the first time they open); only
    // long drops are told, so you know the area has weak signal.
    if(item.source!=='ios'&&gpsBlips(item).length&&!blipping.has(item.id)){blipping.add(item.id);ctx.api('activities/'+item.id+'/fill-blips','POST',{}).then(async saved=>{await ctx.refresh().catch(()=>{});if(detailItem?.item===item&&page==='detail')renderDetail(saved,true);}).catch(()=>{});}
    const blips=new Set(item.source!=='ios'?gpsBlips(item).map(g=>g.i):[]),gaps=forgottenResumes(item).filter(g=>!blips.has(g.i));if(!gaps.length)return;
    // Only gaps you can see on the map are mentioned (over 30 m, bridge.js). A Watch or Health hike's gaps are lost GPS
    // (its pauses come from Health, not a tap); an iPhone recording's are pauses, maybe a forgotten Resume.
    const gps=item.source!=='ios',many=gaps.length>1;
    const card=el('div',{className:'gap-card'},el('h3',{className:'group-title',textContent:gps?(many?`GPS was weak in ${gaps.length} places`:'GPS was weak here'):(many?`${gaps.length} gaps in the track`:'Forgot to resume?')}),
      el('p',{className:'helper',textContent:gps?`The track has ${many?'gaps':'a gap'} where GPS dropped. Fill ${many?'them':'it'} with the likely path?`:(many?'Fill each gap with the likely path?':'Fill the paused gap with the likely path?')}));
    // Several gaps: fill them all at once, each with its likely path, saved one after another (each fill changes the hike).
    if(gaps.length>1){const all=el('button',{className:'primary',textContent:`Fill all ${gaps.length} gaps`,onclick:async()=>{all.disabled=true;activeFill=null;
      let current=item,count=0;try{for(let guard=0;guard<50;guard++){const next=forgottenResumes(current)[0];if(!next)break;
        const r=await ctx.api('activities/'+item.id+'/fill-gap','POST',{pause:next.i});current=await ctx.api('activities/'+item.id,'PUT',{...r.doc,baseUpdatedAt:current.updatedAt});count++;}
        toast(`${count} ${count===1?'gap':'gaps'} filled. Dotted sections are estimated.`);}catch(e){toast(e.message);}
      await ctx.refresh().catch(()=>{});if(detailItem?.item===item&&page==='detail')renderDetail(current,true);}});card.append(all);}
    for(const g of gaps){const row=el('div',{className:'grant-row'}),label=el('span',{textContent:`${hhmm(g.pause.from)}–${hhmm(g.pause.to)} · ${formatDistance(g.straight)} apart${Number.isFinite(g.walked)?` · iPhone counted ${formatDistance(g.walked)} walked`:''}`});
      const fill=el('button',{className:'secondary',textContent:'Fill in the gap',onclick:async()=>{fill.disabled=true;
        // One preview at a time: starting another puts the earlier row back, so Keep always saves what the map shows.
        const token=activeFill=Symbol();card.querySelectorAll('.grant-row').forEach(other=>{if(other!==row)other.reset?.();});
        try{const r=await ctx.api('activities/'+item.id+'/fill-gap','POST',{pause:g.i});if(detailItem?.item!==item||page!=='detail'||activeFill!==token){fill.disabled=false;return;}
          showPreview(r.doc,true);
          const keep=el('button',{textContent:'Keep it',onclick:async()=>{if(activeFill!==token)return;keep.disabled=true;try{const saved=await ctx.api('activities/'+item.id,'PUT',{...r.doc,baseUpdatedAt:item.updatedAt});toast('Gap filled. Dotted section is estimated.');await ctx.refresh().catch(()=>{});if(detailItem?.item===item&&page==='detail')renderDetail(saved,true);}catch(e){keep.disabled=false;toast(e.message);}}});
          const cancel=el('button',{className:'secondary',textContent:'Cancel',onclick:()=>{activeFill=null;showPreview(item,true);row.reset();}});
          row.replaceChildren(el('span',{textContent:`Dotted on the map: ${formatDistance(r.metres)} from ${ASSUMED_FROM[r.source]||r.source}${Number.isFinite(r.walked)?` (iPhone counted ${formatDistance(r.walked)})`:''}.${r.trailsUnavailable?' The trail map could not be reached, so trails were not tried; try again later for a better guess.':''}`}),keep,cancel);}
        catch(e){fill.disabled=false;toast(e.message);}}});
      row.reset=()=>{row.replaceChildren(label,fill);fill.disabled=false;};row.append(label,fill);card.append(row);}
    body.querySelector('.stat-tiles')?.after(card);
  }
  // Recorded on the iPhone while the Apple Watch's Workout app recorded too (imported from Health): offer the Watch's
  // track, a GPS fix every second instead of every ~10 m. The Watch copy is then removed here (it stays in Apple Health).
  function showWatchTwin(item){
    const twin=watchTwin(item,ctx.getActivities());if(!twin)return;
    const use=el('button',{className:'secondary',textContent:'Use Watch track',onclick:async()=>{
      if(!await ask({title:'Use the Apple Watch track?',message:`Replaces the iPhone track with the Watch’s (${formatDistance(twin.distance)}). This can’t be undone.`,confirm:'Use Watch track'}))return;
      use.disabled=true;
      try{const saved=await ctx.api('activities/'+item.id,'PUT',{...withTwinTrack(item,twin),baseUpdatedAt:item.updatedAt});
        // A Watch copy someone can see (shared with people or by link) stays: removing it would end their access unseen.
        const shared=await Promise.all([ctx.api('grants'),ctx.api('shares')].map(p=>p.catch(()=>null))).then(([g,l])=>!g||!l||g.some(x=>x.scope.kind==='activities'&&x.scope.id===twin.id)||l.some(x=>x.scope?.kind==='activities'&&x.scope?.id===twin.id));
        if(!shared){await ctx.api('activities/'+twin.id,'DELETE').catch(()=>toast('Delete Watch copy in My Content.'));}await ctx.refresh().catch(()=>{});
        if(detailItem?.item===item&&page==='detail')window.dispatchEvent(new CustomEvent('open-detail',{detail:{item:ctx.getActivities().find(a=>a.id===item.id)||saved,activity:true}}));
      }catch(e){use.disabled=false;toast(e.message);}}});
    $('detail-body').querySelector('.stat-tiles')?.after(el('div',{className:'grant-row watch-twin'},el('span',{textContent:'Your Apple Watch recorded this hike too, with more precise GPS.'}),use));
  }
  // A hike that just ended shows the weather where it finished (only then: for an older hike it would mislead).
  async function finishWeather(item){
    const p=item.points.at(-1);if(!p)return;
    try{const w=await ctx.api(`weather?lat=${p.lat.toFixed(3)}&lng=${p.lng.toFixed(3)}`),c=w.current||{};if(detailItem?.item!==item||!Number.isFinite(c.temperature_2m))return;
      const temp=units()==='metric'?`${Math.round(c.temperature_2m)}°C`:`${Math.round(c.temperature_2m*9/5+32)}°F`,speed=v=>units()==='metric'?`${Math.round(v)} km/h`:`${Math.round(v/1.609344)} mph`;
      $('detail-body').querySelector('.weather-now')?.remove();
      $('detail-body').querySelector('.stat-tiles')?.after(el('p',{className:'helper weather-now',textContent:`At the finish now: ${temp}${Number.isFinite(c.apparent_temperature)?` (feels ${units()==='metric'?Math.round(c.apparent_temperature)+'°C':Math.round(c.apparent_temperature*9/5+32)+'°F'})`:''}${Number.isFinite(c.wind_speed_10m)?` · wind ${speed(c.wind_speed_10m)}`:''}${Number.isFinite(c.precipitation)&&c.precipitation>0?` · ${c.precipitation} mm rain`:''}`}));}
    catch{}
  }
  async function loadCompanions(shown,mine){
    const request=shown.groupRequest=(shown.groupRequest||0)+1;
    try{
      const {companions}=await ctx.api('activities/'+shown.item.id+'/companions');
      if(detailItem!==shown||page!=='detail'||shown.groupRequest!==request)return;
      const line=$('detail-companions'),box=$('detail-group');
      if(!companions.length){line.hidden=true;box.hidden=true;box.replaceChildren();return;}
      const names=new Intl.ListFormat(undefined,{style:'long',type:'conjunction'}).format(companions.map(c=>c.name));
      line.textContent='Hiked with '+names;line.hidden=false;
      const view=async c=>{try{
        // Resolve through Shared, including the owner: ids can collide across libraries.
        const items=await ctx.api('shared-with-me?kind=activities'),item=items.find(d=>d.sharedBy===c.login&&d.id===c.shared.id);
        if(detailItem!==shown)return;
        if(!item){toast('Hike no longer shared.');loadCompanions(shown,mine);return;}
        window.dispatchEvent(new CustomEvent('open-detail',{detail:{item,activity:true}}));
      }catch(e){toast(e.message);}};
      const row=c=>{const {name,stats:s}=c;return el('tr',{},el('th',{scope:'row'},document.createTextNode(name),c.shared?el('button',{className:'secondary',textContent:'View hike',onclick:()=>view(c)}):null),
        ...[formatDistance(s.distance),duration(s.movingSeconds*1000),s.climb===null?'—':formatElevation(s.climb),new Date(s.endedAt).toLocaleString([],{dateStyle:'short',timeStyle:'short'})].map(textContent=>el('td',{textContent})));
      };
      const table=el('table',{className:'group-stats'},
        el('caption',{className:'group-title',textContent:'Group'}),
        el('thead',{},el('tr',{},...['Hiker','Distance','Moving','Climb','Finished at'].map(textContent=>el('th',{scope:'col',textContent})))),
        el('tbody',{},row({name:'You',stats:activityStats(shown.item)}),...companions.map(row)));
      const allShared=companions.every(c=>mine.some(g=>g.grantee===c.login));
      const share=el('button',{textContent:'Share this hike with '+names,onclick:async()=>{share.disabled=true;try{
        await ctx.api('activities/'+shown.item.id+'/share-with-group','POST',{expected:companions.map(c=>c.login)});
        if(detailItem===shown)await showGrants(shown.item,true);
      }catch(e){toast(e.message);}finally{share.disabled=false;}}});
      const sharing=allShared?el('div',{className:'grant-row'},el('span',{textContent:'Shared with the group'}),el('button',{className:'secondary',textContent:'Manage sharing',onclick:async()=>{await showGrants(shown.item,true);if(detailItem===shown)$('detail-sharing').scrollIntoView({block:'nearest'});}})):share;
      box.replaceChildren(el('div',{className:'group-stats-scroll'},table),el('p',{className:'helper',textContent:'Climb uses barometric heights when recorded, or terrain along the hike.'}),sharing);box.hidden=false;
    }catch{} // Offline or unavailable: the rest of the hike stays usable.
  }
  // A hike still carrying its automatic name ("Hike Nov 16…", "Apple Watch hike · …") gets a suggestion from the
  // summits and named trails its track passes (the same map data as snapping); Use it renames the hike.
  let suggestRequest=0;
  async function suggestHikeName(item){
    // Re-rendering the same hike (a units change) must not stack a second suggestion: only the newest request shows.
    const request=++suggestRequest;
    const pts=item.points.filter(p=>Number.isFinite(p.lat)&&Number.isFinite(p.lng));if(pts.length<2)return;
    const lats=pts.map(p=>p.lat),lngs=pts.map(p=>p.lng),sw={lat:Math.min(...lats),lng:Math.min(...lngs)},ne={lat:Math.max(...lats),lng:Math.max(...lngs)};
    if(distance([sw,ne])>25000)return;
    let name='';try{
      // The place it was headed to (a café, a shop) names it when no summit does: Walk to Sandwich Shop.
      const goal=destinationOf(pts,{outAndBack:!!item.outAndBack});
      const [osm,near]=await Promise.all([ctx.api('network','POST',{points:[sw,ne]}),goal?ctx.api('place-near','POST',goal).catch(()=>null):null]);
      const seen=describeTrack(osm,pts);const shape=routeShape(pts);name=composeName({...seen,loop:shape==='loop',outAndBack:shape==='outAndBack',place:near?.place,length:pathLength(pts)});}catch{return;}
    if(!name||name===item.name||detailItem?.item!==item||request!==suggestRequest)return;
    const use=el('button',{className:'secondary',textContent:'Use it',onclick:async()=>{use.disabled=true;
      try{const saved=await ctx.api('activities/'+item.id,'PUT',{...item,name,baseUpdatedAt:item.updatedAt});await ctx.refresh().catch(()=>{});if(detailItem?.item===item&&page==='detail')renderDetail(saved,true);}
      catch(e){use.disabled=false;toast(e.message);}}});
    $('detail-body').querySelector('.name-suggestion')?.remove();
    $('detail-body').querySelector('.detail-date')?.after(el('p',{className:'name-suggestion'},document.createTextNode('Suggested name: '),el('b',{textContent:name}),use));
  }

  // ---- Playback: a marker retraces the hike at its real pace or faster (pauses skipped) ----
  const pb={item:null,line:null,t:0,playing:false,last:0,raf:0,layer:L.layerGroup().addTo(map),dot:null,walked:null,drawn:0,segOf:null,thin:null};
  const pbSpeed=()=>SPEEDS[+$('pb-speed').value]||60;
  function startPlayback(item){stopPlayback();pb.line=playbackTimeline(item.points,item.pauses,item.startedAt,item.endedAt);pb.t=0;
    if(!(pb.line.total>0))return toast('Playback needs hike timestamps.');
    pb.item=item;
    // Segment of each point, and a thinned set of points (≤ ~3000, segment ends kept) for the walked-so-far line, so a
    // 100,000-point track redraws as cheaply as a short one.
    pb.segOf=new Int32Array(item.points.length);let k=0;trackSegments(item.points,item.pauses).forEach((seg,si)=>{for(let j=0;j<seg.length;j++)pb.segOf[k++]=si;});
    const step=Math.max(1,Math.ceil(item.points.length/3000));pb.thin=[];for(let i=0;i<item.points.length;i++)if(i%step===0||i===item.points.length-1||pb.segOf[i]!==pb.segOf[i-1]||pb.segOf[i]!==pb.segOf[i+1])pb.thin.push(i);
    showPreview(item,true);setState('closed');
    pb.walked=L.polyline([],{color:'#ff7a1a',weight:6,interactive:false}).addTo(pb.layer);
    pb.dot=L.marker([item.points[0].lat,item.points[0].lng],{interactive:false,keyboard:false,zIndexOffset:900,icon:L.divIcon({className:'playback-dot',html:'<span></span>',iconSize:[22,22],iconAnchor:[11,11]})}).addTo(pb.layer);
    $('playback').hidden=false;document.body.classList.add('playing-back');window.dispatchEvent(new Event('playbackchange'));pbDraw(true);pbPlay(true);}
  function stopPlayback(){if(!pb.item&&$('playback').hidden)return;cancelAnimationFrame(pb.raf);pb.playing=false;pb.layer.clearLayers();pb.item=null;$('playback').hidden=true;document.body.classList.remove('playing-back');window.dispatchEvent(new Event('playbackchange'));}
  function pbPlay(on){pb.playing=on&&!!pb.item;if(pb.playing&&pb.t>=pb.line.total)pb.t=0;$('pb-play').textContent=pb.playing?'❚❚':'▶';$('pb-play').setAttribute('aria-label',pb.playing?'Pause':'Play');
    cancelAnimationFrame(pb.raf);if(pb.playing){pb.last=performance.now();pb.raf=requestAnimationFrame(pbTick);}}
  // A frame gap is capped at 250 ms: coming back to a hidden tab continues where it was instead of jumping hours ahead.
  function pbTick(now){if(!pb.playing)return;pb.t=Math.min(pb.line.total,pb.t+Math.min(250,now-pb.last)*pbSpeed());pb.last=now;pbDraw(false);
    if(pb.t>=pb.line.total){pbPlay(false);return;}pb.raf=requestAnimationFrame(pbTick);}
  // The marker moves every frame; the walked-so-far line (from the thinned points) a few times a second.
  function pbDraw(force){const it=pb.item;if(!it)return;const p=positionAt(it.points,pb.line,pb.t);pb.dot.setLatLng([p.lat,p.lng]);
    const now=performance.now();if(force||now-pb.drawn>200){pb.drawn=now;const rings=[];let seg=-1;
      for(const i of pb.thin){if(i>p.index)break;if(pb.segOf[i]!==seg){seg=pb.segOf[i];rings.push([]);}rings.at(-1).push([it.points[i].lat,it.points[i].lng]);}
      if(rings.length&&pb.segOf[p.index]===seg)rings.at(-1).push([p.lat,p.lng]);pb.walked.setLatLngs(rings);}
    $('pb-scrub').value=String(Math.round(pb.t/pb.line.total*1000));
    $('pb-time').textContent=`${clock(pb.t)} / ${clock(pb.line.total)}`;$('pb-dist').textContent=formatDistance(p.distance)+(Number.isFinite(p.altitude)?` · ${formatElevation(p.altitude)}`:'');
    // Follow: keep the marker inside the middle of the visible map (beside the desktop panel, above the phone sheet).
    if($('pb-follow').checked){const pt=map.latLngToContainerPoint([p.lat,p.lng]),size=map.getSize(),left=desktop.matches&&state!=='closed'?panelRight():0,w=size.x-left;
      if(pt.x<left+w*.2||pt.x>left+w*.8||pt.y<size.y*.2||pt.y>size.y*.65)map.panTo(aboveSheet([p.lat,p.lng]),{animate:true,duration:.4});}}
  $('pb-play').onclick=()=>pbPlay(!pb.playing);$('pb-close').onclick=stopPlayback;
  $('pb-scrub').oninput=e=>{if(!pb.item)return;pb.t=+e.target.value/1000*pb.line.total;pbDraw(true);};
  const speedLabel=()=>{$('pb-speed-label').textContent=`${pbSpeed()}×`;};$('pb-speed').oninput=speedLabel;speedLabel();
  // Playback belongs to the track page: leaving it, opening another item (or the trimmed copy), switching tabs,
  // starting a recording or going 3D ends it.
  window.addEventListener('open-detail',e=>{if(pb.item&&e.detail.item!==pb.item)stopPlayback();});
  window.addEventListener('pagechange',()=>{if(pb.item&&page&&page!=='detail')stopPlayback();});// closing the sheet keeps playing, full-screen
  window.addEventListener('tabchange',()=>stopPlayback());
  window.addEventListener('recordingchange',e=>{if(e.detail.active)stopPlayback();});
  $('view-3d').addEventListener('click',()=>stopPlayback(),true);

  // ---- Trim a recorded track: sliders pick the first and last points to keep; the map shows what stays ----
  // Trim mode. On a phone the sheet shrinks to just the trim controls (style.css, body.trimming), so the map above shows
  // where the hike is being cut, and the map follows the end being moved. Leaving the hike or redrawing it ends it.
  function trimMode(on){
    if(document.body.classList.contains('trimming')===on)return;
    document.body.classList.toggle('trimming',on);
    if(state!=='closed')setState(state);// the sheet's own height (trimming: measured) for the map, toasts and fits
  }
  // The trim controls, their map overlay and trim mode, all gone together (the sheet closed, or the hike was left).
  function endTrim(){$('detail-trim')?.replaceChildren();tools.setOverlay3D('trim',null);document.body.classList.remove('trimming');}
  const scene3D=()=>document.body.classList.contains('is-3d')?tools.getScene3D?.():null;
  // The part of the map not covered: below the header, above the sheet on a phone, right of the panel and above the
  // floating menu bar on a desktop. In 3D, the 3D view's own canvas.
  function mapRoom(){
    const scene=scene3D(),c=scene?.getCanvas(),s=c?{x:c.clientWidth,y:c.clientHeight}:map.getSize();
    return desktop.matches?{l:panelRight(),t:90,r:s.x-30,b:s.y-100}:{l:24,t:90,r:s.x-24,b:s.y-sheet.offsetHeight-16};
  }
  function keepInView(p){
    if(!p)return;
    const scene=scene3D(),r=mapRoom(),c=scene?scene.project([p.lng,p.lat]):map.latLngToContainerPoint([p.lat,p.lng]);
    const dx=c.x<r.l?c.x-r.l:c.x>r.r?c.x-r.r:0,dy=c.y<r.t?c.y-r.t:c.y>r.b?c.y-r.b:0;
    if(dx||dy)scene?scene.panBy([dx,dy],{duration:250}):map.panBy([dx,dy]);
  }
  function trimPanel(item){
    const box=$('detail-trim');if(box.childElementCount){box.replaceChildren();trimMode(false);showPreview(item,true);return;}// second tap closes
    const last=item.points.length-1,kept=L.layerGroup().addTo(preview);
    const slider=(value,label)=>el('input',{type:'range',min:0,max:last,step:1,value,ariaLabel:label});
    const start=slider(0,'First point to keep'),end=slider(last,'Last point to keep'),info=el('p',{className:'helper'});
    const when=p=>p.time?new Date(p.time).toLocaleTimeString([],{timeStyle:'short'}):null;
    const draw3D=onNextFrame(({segments,pts})=>{
      if(!preview.hasLayer(kept)||!start.isConnected)return;
      tools.setOverlay3D('trim',{lines:segments.map(line=>({coords:line.map(p=>[p.lng,p.lat]),color:'#2d7ff9',width:7})),
        markers:(pts.length?[pts[0],pts.at(-1)]:[]).map((p,i)=>({...p,key:i,make:()=>el('span',{className:'trim-end '+(i?'last':'first')})}))});
    });
    const draw=moved=>{
      let a=+start.value,b=+end.value;
      if(b-a<1){if(moved===start){a=Math.max(0,b-1);b=a+1;}else{b=Math.min(last,a+1);a=b-1;}start.value=a;end.value=b;}
      const range=trimRange(item,a,b),pts=item.points.slice(range.from,range.to+1),ll=pts.map(p=>[p.lat,p.lng]);
      availability(save,range.reason,'Save trim');save.className=range.reason?'secondary':'primary';kept.clearLayers();
      const segments=trackSegments(pts,item.pauses);
      draw3D({segments,pts});
      if(!pts.length){info.textContent=say(range.reason);return;}
      L.polyline(segments.map(s=>s.map(p=>[p.lat,p.lng])),{color:'#2d7ff9',weight:7,interactive:false}).addTo(kept);
      L.circleMarker(ll[0],{radius:7,color:'#fff',weight:2,fillColor:'#2e9e5b',fillOpacity:1,interactive:false}).addTo(kept);
      L.circleMarker(ll.at(-1),{radius:7,color:'#fff',weight:2,fillColor:'#c0392b',fillOpacity:1,interactive:false}).addTo(kept);
      const times=[when(pts[0]),when(pts.at(-1))];
      info.textContent=(range.reason?say(range.reason)+' ':'')+`Keeps ${formatDistance(trackDistance(pts,item.pauses))} of ${formatDistance(item.distance)}`+(times[0]&&times[1]?`, ${times[0]}–${times[1]}.`:'.');
      // The phone's trim sheet grows or shrinks with this line: the map, toasts and fits use its measured height.
      if(!desktop.matches&&document.body.classList.contains('trimming'))document.body.style.setProperty('--sheet-visible',sheet.offsetHeight+'px');
      if(moved)keepInView(moved===start?pts[0]:pts.at(-1));};// the end being dragged stays on screen
    start.oninput=()=>draw(start);end.oninput=()=>draw(end);
    const save=el('button',{className:'primary',textContent:'Save trim',onclick:async()=>{
      const range=trimRange(item,+start.value,+end.value),origin=navigation;if(range.reason||save.disabled)return;
      start.disabled=end.disabled=true;save.className='secondary';availability(save,'Waiting for confirmation.','Save trim');
      if(!await ask({title:`Trim “${item.name}”?`,message:'The removed parts are deleted from your server and cannot be restored.',confirm:'Trim',danger:true})){start.disabled=end.disabled=false;if(save.isConnected)draw();return;}
      if(!save.isConnected)return;
      availability(save,'Saving…','Save trim');save.className='secondary';
      let saved;
      try{saved=await ctx.api('activities/'+item.id,'PUT',{...trimActivity(item,range.from,range.to),baseUpdatedAt:item.updatedAt});}
      catch(e){start.disabled=end.disabled=false;if(save.isConnected)draw();toast(e.message);return;}
      // Saved. Redraw the trimmed hike only if it is still the one on screen with its sheet open (the save may finish
      // after you moved on, or started playback); otherwise its trim controls just go. Refreshing the library is
      // separate: if that fails the trim still stands, and Save is never offered again against the old version.
      if(currentDetail(item,origin))renderDetail(saved,true);else if(box.contains(save))endTrim();
      
      ctx.refresh().catch(e=>toast(e.message));}});
    const cancel=el('button',{className:'secondary',textContent:'Cancel',onclick:()=>{box.replaceChildren();trimMode(false);showPreview(item,true);}});
    box.replaceChildren(el('h3',{className:'group-title',textContent:'Trim hike'}),
      el('label',{className:'trim-row'},el('span',{textContent:'Start'}),start),
      el('label',{className:'trim-row'},el('span',{textContent:'End'}),end),info,
      el('div',{className:'detail-actions'},save,cancel));
    trimMode(true);
    draw();
    // The whole hike in the map left uncovered by the (now small) sheet.
    requestAnimationFrame(()=>requestAnimationFrame(()=>{
      if(!start.isConnected)return;
      if(desktop.matches)save.scrollIntoView({block:'center'});else body.scrollTop=0;// the controls in view, clear of the panel's own action bar
      ctx.fit(item.points,{animate:true,scene:scene3D()});// 2D or 3D, clear of the sheet
    }));
  }

  // ---- Waypoint page: opens the moment a waypoint is dropped or tapped ----
  const compass=d=>['N','NE','E','SE','S','SW','W','NW'][Math.round(((d%360)+360)%360/45)%8];
  const shownWaypoint=()=>detailItem?.activity==='markups'?detailItem.item:null;
  function renderWaypoint(item){
    clearProfileDot();clearPreview();sheet.dataset.detail='';detailItem={item,activity:'markups',back:waypointPage?.back};
    if(state!=='closed'&&page==='detail')tools.selectBookmark(item.id);
    const origin=navigation,p=item.points[0],target=$('detail-body');
    const save=async patch=>{if(item.pending)return toast('Saving bookmark. Try again shortly.');
      try{const saved=await tools.saveMarkup(item,patch);if(currentDetail(item,origin)){
        // Replacing the inputs here can swallow the tap that just blurred the name.
        item=detailItem.item=waypointPage.item=saved;showDate();}}catch(e){toast(e.message);}};
    // The waypoint's name is the page header, editable in place (as on route and hike pages).
    const nameInput=el('input',{className:'title-input',value:item.name,maxLength:120,ariaLabel:'Bookmark name',spellcheck:false,title:'Rename',
      onkeydown:e=>{if(e.key==='Enter'){e.stopPropagation();e.target.blur();}if(e.key==='Escape'){e.preventDefault();e.stopPropagation();e.target.value=item.name;e.target.blur();}},
      onchange:e=>{const name=e.target.value.trim();if(!name){e.target.value=item.name;return;}save({name});}});
    const hide=el('input',{type:'checkbox',checked:!!item.hidden,onchange:e=>save({hidden:e.target.checked})});
    const fact=(label,value,extra)=>el('div',{className:'waypoint-fact'},el('span',{textContent:label}),value,extra||null);
    const elevation=el('b',{textContent:'…'}),wind=el('b',{textContent:'…'}),arrow=el('span',{className:'wind-arrow',textContent:'↑',hidden:true});
    const actions=detailActions([
      {label:'Share',icon:'share',fn:()=>sharePanel(item,'markups')},
      {label:'Edit',icon:'edit',fn:()=>tools.openMarkup(item)},
      {label:'Directions',icon:'directions',fn:()=>window.open(`https://maps.apple.com/?daddr=${p.lat},${p.lng}`,'_blank','noopener')},
      {label:'Delete',icon:'delete',danger:true,fn:async()=>{
        if(!await askDelete(item.name))return;
        try{await tools.deleteMarkup(item.id);if(shownWaypoint()?.id===item.id&&currentDetail(shownWaypoint(),origin))close();}
        catch(e){toast(e.message);}
      }}
    ]);
    const date=el('p',{className:'detail-date'}),showDate=()=>{date.textContent=item.pending?'Saving…':item.queued?'Saved on this device · waiting to sync':`Saved ${new Date(item.updatedAt).toLocaleString([],{dateStyle:'medium',timeStyle:'short'})}${item.folder?` · ${item.folder}`:''}`;};showDate();
    if(page==='detail')$('panel-title').replaceChildren(nameInput);
    target.replaceChildren(...[
      date,
      el('label',{className:'toggle-row waypoint-hide'},el('span',{textContent:'Hide on map'}),hide),
      el('div',{className:'waypoint-facts'},coordsRow(item),fact('Elevation',elevation),fact('Wind now',wind,arrow)),
      item.notes?el('p',{className:'detail-notes',textContent:item.notes}):null,
      item.photo?el('img',{className:'waypoint-photo',src:item.photo,alt:item.name}):null,
      el('div',{id:'detail-sharing'}),actions].filter(Boolean));
    nameInput.disabled=hide.disabled=!!item.pending;
    // Elevation and current wind fill in when they arrive; a missing reading hides its row.
    ctx.api(`elevation-point?lat=${p.lat}&lng=${p.lng}`).then(v=>{if(shownWaypoint()!==item)return;if(Number.isFinite(v.elevation))elevation.textContent=formatElevation(v.elevation);else elevation.parentElement.hidden=true;}).catch(()=>{elevation.parentElement.hidden=true;});
    ctx.api(`weather?lat=${p.lat.toFixed(3)}&lng=${p.lng.toFixed(3)}`).then(w=>{if(shownWaypoint()!==item)return;const c=w.current||{},kmh=c.wind_speed_10m,dir=c.wind_direction_10m;
      if(!Number.isFinite(kmh)){wind.parentElement.hidden=true;return;}const speed=v=>units()==='metric'?`${Math.round(v)} km/h`:`${Math.round(v/1.609344)} mph`;
      wind.textContent=`${speed(kmh)}${Number.isFinite(dir)?` from ${compass(dir)}`:''}${Number.isFinite(c.wind_gusts_10m)?` · gusts ${speed(c.wind_gusts_10m)}`:''}`;
      // The arrow points where the wind is blowing to.
      if(Number.isFinite(dir)){arrow.hidden=false;arrow.style.transform=`rotate(${dir+180}deg)`;}}).catch(()=>{wind.parentElement.hidden=true;});
    if(!item.pending)showGrants(item,'markups');
  }
  let waypointPage=null;
  window.addEventListener('open-waypoint',e=>{const next=waypointPage={item:e.detail.item,origin:navigation+1,back:'back' in e.detail?e.detail.back:page==='detail'&&detailItem?.restore};
    open('detail',{from:page,size:'half',present:()=>{if(!desktop.matches)setState('half');renderWaypoint(next.item);}});});
  window.addEventListener('waypoint-updated',e=>{const next=waypointPage;if(next?.origin!==navigation||next.item.id!==e.detail.item.id)return;
    next.item=e.detail.item;if(shownNavigation===navigation)renderWaypoint(next.item);});
  window.addEventListener('waypoint-gone',e=>{if(waypointPage?.origin===navigation&&waypointPage.item.id===e.detail.id)close();});

  // ---- Sharing between people on this server ----
  const ownCopy=item=>{const {id:_i,updatedAt:_u,distance:_d,lines:_l,...rest}=structuredClone(item),{sharedBy}=rest;unshare(rest);return {...rest,checkpoints:rest.checkpoints||[],notes:[rest.notes,`Copied from ${sharedBy}.`].filter(Boolean).join('\n')};};
  // A recorded hike as a planned route of its own: the same line (thinned to 2,000 points), no times. The hike stays.
  const creating=new Map();
  async function createOnce(button,action,item,fn){const key=offlineDatabase+'/create/'+JSON.stringify([action,item.sharedBy,item.id]);
    let job=creating.get(key);if(job?.busy)return;
    if(!job){let id;try{id=localStorage.getItem(key);}catch{}job={id:id||crypto.randomUUID()};creating.set(key,job);}
    job.busy=true;button.disabled=true;try{localStorage.setItem(key,job.id);}catch{} // A full store still allows retries in this tab.
    const forget=()=>{creating.delete(key);try{if(localStorage.getItem(key)===job.id)localStorage.removeItem(key);}catch{}};
    try{await fn(job.id);forget();}catch(e){if(e.body?.deleted)forget();toast(e.message);}finally{job.busy=false;button.disabled=false;}}
  async function saveAsRoute(item,id){
    const notes=[`Made from the hike recorded ${new Date(item.startedAt).toLocaleDateString()}.`,item.notes].filter(Boolean).join('\n');
    await ctx.api('routes/'+id,'PUT',{createId:id,name:item.name,points:decimate(item.points,2000),checkpoints:[],notes,...(item.folder?{folder:item.folder}:{})});
    await ctx.refresh().catch(()=>{});toast('Saved as a route');
  }
  async function saveCopy(item,activity,id){
    const kind=activity?'activities':item.kind||'routes',body=ownCopy(item);
    await ctx.api(`${kind}/${id}`,'PUT',{...body,createId:id,...(activity?{source:'import',routeId:null}:{})});
    await ctx.refresh().catch(()=>{});toast('Saved your own copy');
  }
  let members=null;
  const getMembers=async()=>members??=await ctx.api('members');
  const scopeLabel=s=>s.folder!==undefined?`folder “${s.folder}”`:'this item';
  // `activity` is true for a recorded track, 'markups' for a bookmark, otherwise a route.
  const kindOf=a=>a==='markups'?'markups':a?'activities':'routes',itemLabel=a=>a==='markups'?'This bookmark':a?'This hike':'This route';
  // Who saved a route edited by more than one person: the latest save and a few before it. Routes only you edit show nothing.
  const when=at=>new Date(at).toLocaleString([],{dateStyle:'medium',timeStyle:'short'});
  async function showEdited(item){
    const box=$('detail-edited');if(!box)return;
    try{const path=item.sharedBy?(item.canEdit?`collab/${item.grantId}/edits`:null):`routes/${item.id}/edits`,me=ctx.getLogin?.()||'';
      const edits=path?await ctx.api(path):item.editedBy?[{editor:item.editedBy,editorName:item.editedByName,at:item.updatedAt}]:[];
      if(detailItem?.item!==item)return;
      if(new Set(edits.map(e=>e.editor)).size<(item.sharedBy?1:2)||item.sharedBy&&edits.every(e=>e.editor===item.sharedBy)){box.replaceChildren();box.hidden=true;return;}
      const who=e=>e.editor===me?'you':e.editorName||e.editor,[last,...earlier]=edits;
      box.textContent=`Updated by ${who(last)} · ${when(last.at)}`+(earlier.length?`. Before: ${earlier.slice(0,3).map(e=>`${who(e)} · ${when(e.at)}`).join('; ')}`:'');box.hidden=false;}
    catch{if(detailItem?.item===item){box.replaceChildren();box.hidden=true;}}
  }
  async function showGrants(item,activity){
    const box=$('detail-sharing');if(!box)return;
    try{const kind=kindOf(activity),mine=(await ctx.api('grants')).filter(g=>(g.scope.kind===kind&&g.scope.id===item.id)||(item.folder&&g.scope.folder===item.folder));
      // A single route shared on its own can be switched between view-only and editing.
      const level=g=>{const who=g.granteeName||g.grantee;return g.scope.kind==='routes'?levelPicker(g.level,who,async to=>{try{await ctx.api('grants','POST',{grantee:g.grantee,scope:g.scope,level:to});await showGrants(item,activity);}catch(e){toast(e.message);}}):null;};
      if(detailItem?.item!==item)return;box.replaceChildren(...(mine.length?[el('h3',{className:'group-title',textContent:'Shared with'}),...mine.map(g=>el('div',{className:'grant-row'},el('span',{textContent:`${g.granteeName||g.grantee} · ${scopeLabel(g.scope)}${g.level==='edit'?' · can edit':''}`,title:g.grantee}),level(g),el('button',{className:'secondary',textContent:'Stop sharing',onclick:async()=>{try{await ctx.api('grants/'+g.id,'DELETE');showGrants(item,activity);}catch(e){toast(e.message);}}})))]:[]));
      if(activity===true&&!item.sharedBy)await loadCompanions(detailItem,mine);}
    catch{if(detailItem?.item===item)box.replaceChildren();}
  }
  // Share: a pane slides up over the page with everyone invited to this server, each with a round share button (a tick
  // once shared; tapping the tick stops sharing). A route in a folder can be shared alone or with its whole folder.
  let shareRequest=0;
  async function sharePanel(item,activity,{editor=false}={}){
    const origin=navigation,request=++shareRequest,current=()=>request===shareRequest&&(editor?page==='plan'&&ctx.getDoc()===item:currentDetail(item,origin));
    closeShare?.();let people;try{people=await getMembers();}catch(e){if(current())toast(e.message);return;}if(!current())return;
    // The editor's Share also holds the route's links, so it opens with nobody else on the server too.
    const routeLinks=editor?ctx.tools.routeLinks:null;
    if(!people.length&&!routeLinks)return toast('No other members yet');
    const kind=kindOf(activity),SHARE=`<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="17" cy="5" r="2.5"/><circle cx="7" cy="12" r="2.5"/><circle cx="17" cy="19" r="2.5"/><path d="m9.2 10.8 5.6-3.4M9.2 13.2l5.6 3.4"/></svg>`,
      TICK='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
      STOP='<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
      SHARED_SAID={view:'Shared · can view',edit:'Shared · can edit',suggest:'Shared · suggests changes'};
    let justShared=null;
    let folder=false,grants=[];
    const backdrop=el('div',{className:'share-backdrop'}),pane=el('div',{className:'share-pane',role:'dialog'});pane.setAttribute('aria-label','Share with');
    const shut=closeShare=()=>{if(closeShare!==shut)return;closeShare=null;pane.classList.remove('open');backdrop.classList.remove('open');setTimeout(()=>{pane.remove();backdrop.remove();},320);document.removeEventListener('keydown',esc,true);};
    const esc=e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();shut();}};document.addEventListener('keydown',esc,true);backdrop.onclick=shut;
    const scope=()=>folder?{folder:item.folder}:{kind,id:item.id};
    const grantFor=login=>grants.find(g=>g.grantee===login&&(folder?g.scope.folder===item.folder:g.scope.kind===kind&&g.scope.id===item.id));
    const list=el('div',{className:'share-people'}),hint=el('p',{className:'helper'});
    const initials=n=>String(n).split(/\s+/).filter(Boolean).slice(0,2).map(w=>w[0].toUpperCase()).join('');
    function draw(){
      hint.textContent=kind==='routes'&&!folder
        ? (editor?'Shares with edit access.':'Shares with view access.')+' You can change access after sharing.'
        :'They can view it and save their own copy.';
      list.replaceChildren(...people.map(p=>{const who=p.name||p.login,g=grantFor(p.login);
      const b=el('button',{type:'button',className:'share-go'+(g?' done':''),title:g?`Stop sharing with ${who}`:`Share with ${who}`});b.setAttribute('aria-label',b.title);b.innerHTML=g?STOP:SHARE;
      b.onclick=async()=>{b.disabled=true;try{
        if(g){await ctx.api('grants/'+g.id,'DELETE');}
        else{if(folder&&!await ask({title:`Share “${item.folder}” with ${who}?`,message:'Shares everything in this folder, now and later.',confirm:'Share'})){b.disabled=false;return;}
          await ctx.api('grants','POST',{grantee:p.login,scope:scope(),...(editor&&!folder?{level:'edit'}:{})});justShared=p.login;}
        await load();showGrants(item,activity);}catch(e){toast(e.message);b.disabled=false;}};
      // A route shared on its own: view only, edit directly (into your route), or suggest changes you accept. You keep
      // delete and sharing either way.
      const edit=g&&!folder&&kind==='routes'?levelPicker(g.level,who,async to=>{try{await ctx.api('grants','POST',{grantee:p.login,scope:scope(),level:to});}catch(e){toast(e.message);}await load();showGrants(item,activity);}):null;
      return el('div',{className:'share-person'},el('span',{className:'share-avatar',textContent:initials(who),'aria-hidden':'true'}),
        el('span',{className:'share-who'},el('b',{textContent:who}),g?sharedSaid(g,p.login):el('small',{textContent:p.login})),edit,b);}));justShared=null;}
    // Once shared, the row says so with a check that stays; it pops in just after this tap.
    const sharedSaid=(g,login)=>{const said=el('small',{className:'share-done'+(login===justShared?' just':'')},el('span',{className:'share-check'}),el('span',{textContent:kind==='routes'&&!folder?SHARED_SAID[g.level]||SHARED_SAID.view:'Shared'}));
      said.firstChild.innerHTML=TICK;return said;};
    async function load(){try{grants=await ctx.api('grants');}catch{grants=[];}draw();}
    const tabs=item.folder?el('div',{className:'segmented share-scope',role:'radiogroup'},...[[false,itemLabel(activity)],[true,`Folder “${item.folder}”`]].map(([f,label])=>{
      const t=el('button',{type:'button',role:'radio',className:f?'':'selected',textContent:label});t.setAttribute('aria-checked',String(!f));
      t.onclick=()=>{folder=f;tabs.querySelectorAll('button').forEach(x=>{const on=x===t;x.classList.toggle('selected',on);x.setAttribute('aria-checked',String(on));});draw();};return t;})):null;
    const close=el('button',{type:'button',className:'icon-button share-close',textContent:'×',onclick:shut});close.setAttribute('aria-label','Close');
    const LINK='<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>';
    const LOCK='<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>',GLOBE='<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/></svg>';
    const linkButton=(label,detail,run,icon=LINK)=>{const b=el('button',{type:'button',className:'share-link'},el('span',{className:'share-link-icon'}),el('span',{className:'share-who'},el('b',{textContent:label}),el('small',{textContent:detail})));
      b.firstChild.innerHTML=icon;b.onclick=async()=>{b.disabled=true;try{await run();}finally{b.disabled=false;}};return b;};
    const links=routeLinks?el('div',{className:'share-links'},el('h4',{textContent:'Links'}),
      linkButton('Copy private link','Opens for people signed in to this server',routeLinks.privateLink,LOCK),
      linkButton('Create view-only public link','Anyone with the link can view it',routeLinks.publicLink,GLOBE)):null;
    const nobody=!people.length?el('p',{className:'helper',textContent:'No other members yet'}):null;
    pane.append(el('div',{className:'share-grip'}),el('div',{className:'share-head'},el('h3',{textContent:`Share “${item.name}”`}),close),...(tabs&&people.length?[tabs]:[]),...(nobody?[nobody]:[list,hint]));
    if(links)pane.append(links);
    document.body.append(backdrop,pane);await load();
    requestAnimationFrame(()=>requestAnimationFrame(()=>{if(closeShare!==shut||!current())return;backdrop.classList.add('open');pane.classList.add('open');}));
  }
  // ---- New in My Content, on this device: yellow for a route sent here from a computer, blue for something another
  // member shared. A dot stays on the item, its list and the My Content tab until the item is opened. Routes whose map is
  // saved on this device carry the offline icon. ----
  const NEW_KEY='route-crafter-new',sharedKey=i=>`${i.grantId}:${i.kind}:${i.id}`;
  const news=()=>{try{return JSON.parse(localStorage.getItem(NEW_KEY))||{};}catch{return {};}};
  const keepNews=v=>{try{localStorage.setItem(NEW_KEY,JSON.stringify(v));}catch{}paintNews();};
  function markNew(key,kind){const v=news();v.items={...v.items,[key]:kind};keepNews(v);}
  // What was already shared before this device first looked is not new.
  function noticeShared(items){const v=news(),keys=items.filter(i=>i.kind!=='markups').map(sharedKey);
    if(!v.seen){v.seen=keys;}else{const seen=new Set(v.seen);for(const k of keys)if(!seen.has(k)){v.items={...v.items,[k]:'shared'};v.seen.push(k);}
      // Shares withdrawn since are forgotten.
      const now=new Set(keys);v.seen=v.seen.filter(k=>now.has(k));for(const k of Object.keys(v.items||{}))if(v.items[k]==='shared'&&!now.has(k))delete v.items[k];}
    keepNews(v);}
  window.addEventListener('open-detail',e=>{const {item}=e.detail,v=news(),key=item.sharedBy?sharedKey(item):item.id;if(v.items?.[key]){delete v.items[key];keepNews(v);}});
  // Status beside each route and recorded hike (as OneDrive): a cloud when it is on the server only, a green check when
  // its map is saved on this device. Shown only where maps are saved for routes (not on a computer); drafts have none.
  const STATUS={partial:['','<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 4 2.5 20h19zM12 10v4.5M12 17v1"/></svg>'],
    saved:['Saved for offline use on this device','<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8 12.3 2.8 2.8L16.2 9.6"/></svg>'],
    cloud:['On your server. Open it and tap Download to use it with no signal.','<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18.5h10.5a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.6 9.3 4.6 4.6 0 0 0 7 18.5z"/></svg>']};
  // A route whose map is downloading shows its progress in the lists too (left its page while it runs): a filling ring.
  const jobRing=p=>{const C=2*Math.PI*9;return `<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-opacity=".25" stroke-width="2.4"/><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="${C}" stroke-dashoffset="${C*(1-p)}" transform="rotate(-90 12 12)"/></svg><b>${Math.round(p*100)}%</b>`;};
  function paintJob(id){const job=routeDownloads.get(id);if(!job)return;
    const q=CSS.escape(id);
    for(const row of document.querySelectorAll(`#library-items .list-row[data-id="${q}"],#activity-items .list-row[data-id="${q}"],#shared-items .list-row[data-pack="${q}"]`)){
      let icon=row.querySelector('.row-status');if(!icon){icon=el('span',{className:'row-status'});row.querySelector('.row-more')?.before(icon);}
      const pct=Math.round((job.pct||0)*100),said=`Downloading the offline map: ${pct}%`;
      icon.dataset.state='downloading';icon.title=said;icon.setAttribute('aria-label',said);icon.innerHTML=jobRing(job.pct||0);}}
  let newsRevision=0;
  async function paintNews(){const revision=++newsRevision,items=news().items||{},kinds=new Set(Object.values(items));
    const saved=new Map((await listPacks().catch(()=>[])).map(p=>[p.routeId,p]));
    if(revision!==newsRevision)return;
    for(const row of document.querySelectorAll('#library-items .list-row,#activity-items .list-row,#shared-items .list-row')){const key=row.dataset.key||row.dataset.id,kind=items[key];
      row.classList.toggle('new-sent',kind==='sent');row.classList.toggle('new-shared',kind==='shared');
      const pk=row.closest('#shared-items')?row.dataset.pack:row.dataset.id;if(pk&&routeDownloads.has(pk)){paintJob(pk);continue;}
      const coverage=packStatus(saved.get(row.dataset.id),row.dataset.updatedAt);
      const state=!row.dataset.id||row.dataset.draft||!row.closest('#library-items,#activity-items')||noRecording()?null:coverage==='complete'?'saved':coverage;let icon=row.querySelector('.row-status');
      if(!state){icon?.remove();continue;}
      if(!icon){icon=el('span',{className:'row-status'});row.querySelector('.row-more')?.before(icon);}
      if(icon.dataset.state!==state){icon.dataset.state=state;const [hint,svg]=STATUS[state]||STATUS.cloud;icon.title=say(state==='partial'||state==='update'?packAction[state]:hint);icon.setAttribute('aria-label',icon.title);icon.innerHTML=svg;}}
    const routesNew=Object.entries(items).filter(([,k])=>k==='sent').length;
    for(const t of document.querySelectorAll('.tabbar [data-tab="routes"]')){t.classList.toggle('new-sent',kinds.has('sent'));t.classList.toggle('new-shared',kinds.has('shared'));}
    document.querySelector('[data-content-tab="routes"]')?.classList.toggle('new-sent',routesNew>0);
    document.querySelector('[data-content-tab="shared"]')?.classList.toggle('new-shared',kinds.has('shared'));}
  window.addEventListener('content-filtered',paintNews);window.addEventListener('librarychange',()=>paintNews());window.addEventListener('packschange',()=>paintNews());
  // Shares are checked at start, so the tab shows a new one before My Content is opened.
  setTimeout(()=>ctx.api('shared-with-me').then(noticeShared,()=>{}),2500);
  // ---- Shared with you, as it happens: your own live stream (server.mjs /api/me/live) tells every open tab the moment
  // someone shares something with you (or changes it to editable), without a reload. ----
  const sharedNow=()=>ctx.api('shared-with-me').then(items=>{noticeShared(items);window.dispatchEvent(new CustomEvent('shared-changed'));if(!$('shared-items')?.closest('[hidden]'))loadShared();return items;});
  // From a route's menu on the map (app.js routeMenu): straight into the planner, a shared route at its latest version.
  // Something was just added to the open route from the map: its planner shows, to see and name it.
  window.addEventListener('show-plan',e=>{open('plan');setState(['peek','half','full','dock','tucked'].includes(e.detail)?e.detail:'peek');});
  window.addEventListener('edit-route',async e=>{const item=e.detail?.item;if(!item)return;
    try{const route=item.sharedBy?await ctx.api('collab/'+item.grantId):item;if(await ctx.openItem(route,false,{fit:false})){open('plan');setState('peek');fitIfOffscreen();}}
    catch(err){toast(err.status===404?'Route editing access ended.':err.message);}});
  function shareNotice({name,sharedByName,sharedBy,level,kind,grantId}){
    document.querySelector('.share-notice')?.remove();
    const what=kind==='folder'?`the folder “${name}”`:`“${name}”`,how=level==='edit'?' for editing':'';
    const box=el('div',{className:'share-notice',role:'status'}),text=el('span',{textContent:`${sharedByName||sharedBy} shared ${what} with you${how}.`});
    const openIt=el('button',{className:'primary',type:'button',textContent:'Open'}),dismiss=el('button',{className:'icon',type:'button',textContent:'×'});dismiss.setAttribute('aria-label','Dismiss');
    const done=()=>{clearTimeout(timer);box.remove();};const timer=setTimeout(done,15000);
    dismiss.onclick=done;
    openIt.onclick=async()=>{done();try{const items=await sharedNow(),item=items.find(i=>i.grantId===grantId&&i.kind!=='markups');
      if(item)window.dispatchEvent(new CustomEvent('open-detail',{detail:{item,activity:item.kind==='activities'}}));
      else{open('routes');document.querySelector('[data-content-tab="shared"]')?.click();}}catch(e){toast(e.message);}};
    box.append(text,openIt,dismiss);document.body.append(box);
  }
  {let failures=0;const listen=()=>{if(typeof EventSource!=='function')return;
    const source=new EventSource(`/api/me/live?client=${crypto.randomUUID()}`);
    source.addEventListener('hello',()=>{failures=0;if(ctx.getDoc().grantId)window.dispatchEvent(new Event('shared-changed'));});
    source.addEventListener('shared',e=>{const v=JSON.parse(e.data);sharedNow().catch(()=>{});shareNotice(v);});
    source.addEventListener('unshared',()=>{sharedNow().catch(()=>{});});
    // A suggestion came, went or was decided on one of your routes: the chips update.
    source.addEventListener('activity',()=>window.dispatchEvent(new CustomEvent('activity-changed')));
    // A refusal (signed out, a restart) ends the stream: try again later, waiting longer each time.
    source.onerror=()=>{if(source.readyState===2)setTimeout(listen,Math.min(300000,5000*2**Math.min(failures++,6)));};};
    setTimeout(listen,3000);}
  let sharedRevision=0;
  async function loadShared(){
    const revision=++sharedRevision,list=$('shared-items'),help=$('shared-help');
    try{const items=await ctx.api('shared-with-me');if(revision!==sharedRevision)return;help.hidden=!items.length;$('shared-count').textContent=items.length;
      list.replaceChildren(...(items.length?items.map(item=>{const activity=item.kind==='activities',row=el('button',{className:'list-row'});
        const sw=el('span',{className:'row-swatch'+(activity?' track':'')});sw.style.setProperty('--swatch',activity?'#c06942':item.color||'#274e3c');sw.setAttribute('aria-hidden','true');
        const meta=[item.distance?formatDistance(item.distance):null,item.kind==='markups'?'Bookmark':null,`from ${item.sharedByName||item.sharedBy}`].filter(Boolean).join(' · ');
        row.append(sw,el('span',{className:'row-text'},el('b',{textContent:item.name}),el('small',{textContent:meta})),el('span',{className:'row-more',textContent:'›'}));
        row.setAttribute('aria-label',`${item.name}, ${meta}`);row.dataset.key=sharedKey(item);if(item.kind==='routes')row.dataset.pack=packKey(item);
        const hide=el('button',{className:'icon row-hide',textContent:'×',title:'Remove from Shared'});hide.setAttribute('aria-label',`Remove ${item.name} from Shared`);hide.onclick=async e=>{e.stopPropagation();if(!await ask({title:`Remove “${item.name}” from Shared?`,message:`${item.sharedByName||item.sharedBy} keeps it and can share it again.`,confirm:'Remove'}))return;try{await ctx.api('shared-with-me/'+item.grantId,'DELETE');loadShared();}catch(err){toast(err.message);}};row.append(hide);
        row.onclick=()=>{if(item.kind==='markups'){const p=item.points[0];map.setView([p.lat,p.lng],15);close();toast(`${item.name}, shared by ${item.sharedByName||item.sharedBy}.`);return;}window.dispatchEvent(new CustomEvent('open-detail',{detail:{item,activity}}));};
        return row;}):[el('p',{className:'helper',textContent:'Nothing shared with you yet'})]));noticeShared(items);}
    catch(e){if(revision!==sharedRevision)return;help.hidden=true;list.replaceChildren(el('p',{className:'helper',textContent:e.message}));}
  }
  // ---- Select Content: pick items from every kind, then act on all of them ----
  const picked=new Set();let selectRevision=0;
  function closeSelectPanel(){selectRevision++;$('select-panel').replaceChildren();}
  let selectItems=[],selectMarkups=[],shownKeys=new Set();
  const keyOf=i=>i.kind+':'+i.doc.id;
  $('library-select').onclick=()=>{closeSelectPanel();picked.clear();open('select',{size:'full'});};
  // Bookmarks are fetched once when Select opens; searching filters what is already here.
  async function renderSelect(fetch=false){
    if(fetch){selectMarkups=[];try{selectMarkups=await ctx.api('markups');}catch{}}const markups=selectMarkups;
    const routes=ctx.getRoutes().filter(r=>!r.sharedBy),tracks=ctx.getActivities().filter(a=>!a.sharedBy);
    const groups=[['Routes','routes',routes,'Route'],['Hikes','activities',tracks,'Hike'],['Bookmarks','markups',markups.filter(m=>m.type==='waypoint'),'Bookmark'],['Lines','markups',markups.filter(m=>m.type==='line'),'Line'],['Areas','markups',markups.filter(m=>m.type==='area'),'Area']];
    selectItems=groups.flatMap(([,kind,docs])=>docs.map(doc=>({kind,doc})));
    const q=$('select-search').value.trim().toLowerCase();shownKeys=new Set();
    $('select-groups').replaceChildren(...groups.map(([label,kind,docs,noun])=>{
      const shown=docs.filter(d=>!q||d.name.toLowerCase().includes(q));
      const box=el('details',{className:'select-group',open:shown.length>0},el('summary',{},el('b',{textContent:label}),el('small',{textContent:` (${shown.length})`})));
      for(const doc of shown){const key=kind+':'+doc.id;shownKeys.add(key);const check=el('input',{type:'checkbox',checked:picked.has(key)});
        check.onchange=()=>{closeSelectPanel();check.checked?picked.add(key):picked.delete(key);selectState();};
        const sw=el('span',{className:'row-swatch'+(kind==='activities'?' track':'')});sw.style.setProperty('--swatch',doc.color||(kind==='activities'?'#c06942':'#274e3c'));
        const when=doc.startedAt||doc.updatedAt;
        box.append(el('label',{className:'select-row'},check,sw,el('span',{className:'row-text'},el('b',{textContent:doc.name}),el('small',{textContent:[noun,listDate(doc.name,when),doc.folder||null].filter(Boolean).join(' · ')}))));}
      return box;}));
    selectState();
  }
  function selectState(){
    const n=picked.size,all=selectItems.length,q=$('select-search').value.trim().toLowerCase();
    // Selected items a search hides still count: say so, so nothing is acted on unseen.
    const hidden=q?selectItems.filter(i=>picked.has(keyOf(i))&&!i.doc.name.toLowerCase().includes(q)).length:0;
    const shownPicked=[...shownKeys].filter(k=>picked.has(k)).length;
    $('select-count').textContent=n?`${n} selected${hidden?` (${hidden} not shown)`:''}`:'';$('select-all').checked=shownKeys.size>0&&shownPicked===shownKeys.size;$('select-all').indeterminate=shownPicked>0&&shownPicked<shownKeys.size;
    $('select-actions').querySelectorAll('button').forEach(b=>b.disabled=!n);
  }
  $('select-search').oninput=()=>renderSelect();
  // Select all takes only what the search shows; clearing it clears those.
  $('select-all').onchange=e=>{closeSelectPanel();for(const k of shownKeys)e.target.checked?picked.add(k):picked.delete(k);renderSelect();};
  const chosen=()=>selectItems.filter(i=>picked.has(keyOf(i)));
  const afterBulk=async message=>{closeSelectPanel();picked.clear();await ctx.refresh().catch(()=>{});await ctx.tools?.refresh?.().catch?.(()=>{});toast(message);renderSelect(true);};
  // Several saves: report how many worked rather than stopping at the first failure.
  const each=async(items,fn)=>{let ok=0,failed=0;for(const i of items){try{await fn(i);ok++;}catch{failed++;}}return {ok,failed};};
  const plural=(n,w)=>`${n} item${n===1?'':'s'} ${w}`;
  const SELECT_ICONS={folder:'<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/>',share:'<circle cx="17" cy="5" r="2.5"/><circle cx="7" cy="12" r="2.5"/><circle cx="17" cy="19" r="2.5"/><path d="m9.2 10.8 5.6-3.4M9.2 13.2l5.6 3.4"/>',
    export:'<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M5 19h14"/>',delete:'<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>'};
  const selectAction=(label,icon,fn,danger)=>{const b=el('button',{type:'button',className:'round-action'+(danger?' danger':''),title:label,onclick:fn});
    b.innerHTML=`<span class="ring">${actionIcon(SELECT_ICONS[icon])}</span><span class="label"></span>`;b.querySelector('.label').textContent=label;return b;};
  $('select-actions').replaceChildren(
    selectAction('Add to Folder','folder',()=>{closeSelectPanel();const items=chosen(),folders=tools.folderNames('',selectMarkups);
      const input=el('input',{type:'text',placeholder:'Folder name',maxLength:120,value:''});input.setAttribute('list','select-folders');
      const list=el('datalist',{id:'select-folders'},...folders.map(f=>el('option',{value:f})));
      const save=el('button',{type:'button',className:'primary',textContent:'Move',onclick:async()=>{const folder=input.value.trim();save.disabled=true;
        const changed=[];const r=await each(items,async i=>{const baseUpdatedAt=i.doc.updatedAt,saved=i.kind==='markups'?await tools.saveMarkup(i.doc,{folder}):await ctx.api(`${i.kind}/${i.doc.id}`,'PUT',{...i.doc,folder,baseUpdatedAt});changed.push({...saved,baseUpdatedAt});});window.dispatchEvent(new CustomEvent('items-changed',{detail:{updated:changed}}));
        await afterBulk(`${plural(r.ok,'moved')}.${r.failed?` ${r.failed} failed.`:''}`);}});
      $('select-panel').replaceChildren(el('div',{className:'select-card'},el('b',{textContent:`Move ${plural(items.length,'')}to a folder`}),el('div',{className:'search-row'},input,list,save),el('p',{className:'helper',textContent:'Leave it empty to take them out of their folders.'})));input.focus();}),
    selectAction('Share','share',async()=>{closeSelectPanel();const items=chosen(),revision=selectRevision,origin=navigation;try{const people=await getMembers();if(revision!==selectRevision||navigation!==origin)return;
      if(!people.length)return toast('No other members yet');
      $('select-panel').replaceChildren(el('div',{className:'select-card'},el('b',{textContent:`Share ${plural(items.length,'')}with`}),...people.map(p=>el('div',{className:'grant-row'},el('span',{textContent:p.name||p.login,title:p.login}),
        el('button',{type:'button',className:'secondary',textContent:'Share',onclick:async e=>{e.target.disabled=true;const r=await each(items,i=>ctx.api('grants','POST',{grantee:p.login,scope:{kind:i.kind,id:i.doc.id}}));
          await afterBulk(`${plural(r.ok,'shared')}.${r.failed?` ${r.failed} failed.`:''}`);}}))),
        el('p',{className:'helper',textContent:'They can view and copy them.'})));}catch(e){toast(e.message);}}),
    selectAction('Export','export',()=>{const items=chosen().map(i=>({...i.doc,type:i.kind==='markups'?i.doc.type:undefined}));
      const url=URL.createObjectURL(new Blob([exportKML(items)],{type:'application/vnd.google-earth.kml+xml'})),a=el('a',{href:url,download:`route-crafter-${items.length}-items.kml`});a.click();setTimeout(()=>URL.revokeObjectURL(url),5000);toast(`Exported ${plural(items.length,'')}as KML.`);}),
    selectAction('Delete','delete',async()=>{const items=chosen();
      const names=items.slice(0,5).map(i=>`• ${i.doc.name}`).join('\n')+(items.length>5?`\n…and ${items.length-5} more`:'');
      const confirmed=items.length===1?await askDelete(items[0].doc.name):await ask({title:`Delete ${items.length} items?`,message:`${names}\n\nThey are removed from your server. This cannot be undone.`,confirm:'Delete',danger:true});
      if(!confirmed)return;
      const gone=[];const r=await each(items,async i=>{if(i.kind==='markups')await tools.deleteMarkup(i.doc.id);else await ctx.api(`${i.kind}/${i.doc.id}`,'DELETE');gone.push(i.doc.id);});window.dispatchEvent(new CustomEvent('items-changed',{detail:{deleted:gone}}));await afterBulk(`${plural(r.ok,'deleted')}.${r.failed?` ${r.failed} failed.`:''}`);},true));

  // Moving time (elapsed minus pauses) unless moving is false.
  function elapsed(item,moving=true){return duration(Date.parse(item.endedAt)-Date.parse(item.startedAt)-(moving?pausedMs(item):0));}
  function duration(ms){if(!(ms>0))return '—';if(ms<60000)return '<1 min';const m=Math.round(ms/60000);return m<60?`${m} min`:`${Math.floor(m/60)} h ${String(m%60).padStart(2,'0')} min`;}
  function fetchProfile(item,activity=false){
    const geometry=geometryKey(item.points);
    const key=activity?'activity:'+JSON.stringify([item.sharedBy,item.id,item.updatedAt,geometry]):'geometry:'+geometry;
    let request=profiles.get(key);
    if(!request){
      request=(activity?(item.elevationSource==='barometer'||walkedSegments(item.points,item.pauses).every(seg=>seg.every(p=>Number.isFinite(p.terrainAltitude)))
        ?Promise.resolve(recordedProfile(item)):ctx.api('hike-elevation','POST',item).then(recordedProfile)):ctx.api('elevation','POST',{points:item.points.map(({lat,lng})=>({lat,lng}))})).catch(error=>{
        if(profiles.get(key)===request)profiles.delete(key);
        throw error;
      });
      profiles.set(key,request);
      if(profiles.size>20)profiles.delete(profiles.keys().next().value);
    }
    return request;
  }
  {
    let timer,shownKey,failedKey,mainKey;
    const paintPlanProfile=e=>{
      if(e?.type==='pagechange'||e?.type==='online'){failedKey=undefined;mainKey=undefined;}
      clearTimeout(timer);
      const collapsed=!desktop.matches&&state==='tucked';
      timer=setTimeout(async()=>{
        const box=$('plan-profile'),d=ctx.getDoc?.();
        if(!box)return;
        // The chart follows the edited line. Waypoints and the weather timeline
        // still follow the main route, even when the edited line is empty.
        if(page==='plan'&&d?._main?.points.length>1){
          const key=geometryKey(d._main.points);
          if(key!==mainKey){
            mainKey=key;
            fetchProfile(d._main).then(v=>ctx.onRouteProfile(key,v),()=>ctx.onRouteProfile(key,null));
          }
        }else mainKey=undefined;
        if(page!=='plan'||!d||d.points.length<2){
          if(!box.hidden)clearProfileDot();
          box.hidden=true;shownKey=undefined;return;
        }
        const key=geometryKey(d.points),drawn=key+JSON.stringify((d.checkpoints||[]).map(c=>[c.lat,c.lng,c.name]));
        if(drawn===shownKey&&!box.hidden||key===failedKey)return;
        if(box.hidden){box.hidden=false;box.replaceChildren(el('div',{className:'skeleton skeleton-chart','aria-hidden':'true'}));}
        const moved=()=>page!=='plan'||ctx.getDoc?.()!==d||geometryKey(d.points)!==key;const marks=structuredClone(d.checkpoints||[]);
        try{
          const v=await fetchProfile(d);
          if(moved())return;
          ctx.onRouteProfile(key,v);
          clearProfileDot();box.replaceChildren(profileChart(v,marks));shownKey=drawn;failedKey=undefined;
        }catch{
          if(moved())return;
          ctx.onRouteProfile(key,null);failedKey=key;shownKey=undefined;clearProfileDot();
          box.replaceChildren(el('p',{className:'helper',textContent:'Elevation unavailable right now.'}));
        }
      },collapsed?2000:700);
    };
    for(const event of ['routechange','pagechange','sheetstate','online'])window.addEventListener(event,paintPlanProfile);
  }
  function refreshDetailPace(){
    const element=$('detail-time');
    if(element&&detailItem?.profileReady&&!detailItem.activity)ctx.paintRoutePace(element,detailItem.item);
  }
  async function loadProfile(item){
    const shown=detailItem,activity=shown.activity,chart=$('detail-profile');
    const elevationTiles=[['detail-gain','gain'],['detail-loss','loss'],['detail-high','max']];
    const paintTiles=value=>{
      for(const [id,metric] of elevationTiles){
        const field=$(id),available=Number.isFinite(value?.[metric]);
        field.closest('.tile').hidden=!available;
        if(available)field.textContent=formatElevation(value[metric]);
      }
    };
    if((item.points?.length??0)<2){
      paintTiles(null);chart.hidden=true;
      if(!activity)$('detail-time').closest('.tile').hidden=true;
      return;
    }
    const key=geometryKey(item.points);
    try{
      const value=await fetchProfile(item,activity);
      if(detailItem!==shown)return;
      if(activity&&!value.samples.length){paintTiles(null);chart.hidden=true;return;}
      chart.replaceChildren(profileChart(value,activity?[]:item.checkpoints));
      chart.hidden=false;
      paintTiles(value);
      if(!activity){shown.profileReady=true;ctx.onRouteProfile(key,value);}
    }catch{
      if(detailItem!==shown)return;
      paintTiles(null);
      chart.hidden=true;
      if(!activity){shown.profileReady=true;ctx.onRouteProfile(key,null);}
    }
  }
  function profileChart(v,waypoints=[]){
    const ns='http://www.w3.org/2000/svg',W=600,H=190,left=66,right=10,top=14,bottom=26,s=v.samples,mk=(tag,attrs={},text)=>{const n=document.createElementNS(ns,tag);for(const [k,val] of Object.entries(attrs))n.setAttribute(k,val);if(text!==undefined)n.textContent=text;return n;};
    const total=v.distance??s.at(-1).distance;
    // Elevation gridlines at round values in the display unit (ft or m), spanning the profile with a little headroom.
    const lo=elevationValue(v.min),hi=elevationValue(v.max),raw=Math.max(1,hi-lo)/4,mag=10**Math.floor(Math.log10(raw)),step=[1,2,2.5,5,10].map(f=>f*mag).find(f=>f>=raw);
    const from=Math.floor(lo/step)*step,to=Math.max(from+step,Math.ceil(hi/step)*step);
    const x=d=>left+d/(total||1)*(W-left-right),y=a=>H-bottom-(elevationValue(a)-from)/(to-from)*(H-top-bottom);
    const svg=mk('svg',{viewBox:`0 0 ${W} ${H}`,role:'slider',tabindex:'0','aria-valuemin':'0','aria-valuemax':String(Math.round(total)),'aria-valuenow':'0',
      'aria-label':`Elevation profile: lowest ${formatElevation(v.min)}, highest ${formatElevation(v.max)}, ${formatElevation(v.gain)} of climbing over ${formatDistance(total)}. Drag or use arrow keys to follow it on the map.`});
    for(let e=from;e<=to+1e-9;e+=step){const gy=(H-bottom-(e-from)/(to-from)*(H-top-bottom)).toFixed(1);svg.append(mk('line',{x1:left,x2:W-right,y1:gy,y2:gy,class:'profile-grid'}),mk('text',{x:left-6,y:Number(gy)+4,'text-anchor':'end',class:'profile-axis'},Math.round(e).toLocaleString()+(e+step>to+1e-9?' '+elevationUnit():'')));}
    const runs=[];
    for(const p of s){if(!runs.length||runs.at(-1)[0].seg!==p.seg)runs.push([]);runs.at(-1).push(p);}
    for(const run of runs){
      const line=run.map(p=>`${x(p.distance).toFixed(1)},${y(p.altitude).toFixed(1)}`).join(' ');
      svg.append(mk('polygon',{points:`${x(run[0].distance)},${H-bottom} ${line} ${x(run.at(-1).distance)},${H-bottom}`,class:'profile-area'}),mk('polyline',{points:line,class:'profile-line'}));
    }
    const label=(p,text,cls)=>{const g=mk('g',{class:cls});g.append(mk('circle',{cx:x(p.distance),cy:y(p.altitude),r:5}),mk('text',{x:Math.min(W-70,Math.max(left+2,x(p.distance)-30)),y:Math.max(12,y(p.altitude)-10)},text));svg.append(g);};
    const high=s.reduce((a,b)=>b.altitude>a.altitude?b:a),low=s.reduce((a,b)=>b.altitude<a.altitude?b:a);
    label(low,'↓ '+formatElevation(low.altitude),'profile-low');label(high,'↑ '+formatElevation(high.altitude),'profile-high');
    // Waypoints: a small green dot where each one sits along the line (projected onto it; none if over 300 m off it).
    for(const c of waypoints||[]){if(!Number.isFinite(c?.lat)||!Number.isFinite(c?.lng))continue;const k=Math.cos(c.lat*Math.PI/180)*111320,m=111320;let best=null,bd=Infinity;
      for(let i=1;i<s.length;i++){const a=s[i-1],b=s[i];if(!Number.isFinite(a.lat)||!Number.isFinite(b.lat))continue;
        const ax=(a.lng-c.lng)*k,ay=(a.lat-c.lat)*m,dx=(b.lng-a.lng)*k,dy=(b.lat-a.lat)*m,len=dx*dx+dy*dy,t=len?Math.max(0,Math.min(1,-(ax*dx+ay*dy)/len)):0,d=Math.hypot(ax+t*dx,ay+t*dy);
        if(d<bd){bd=d;best={distance:a.distance+(b.distance-a.distance)*t,altitude:a.altitude+(b.altitude-a.altitude)*t};}}
      if(!best||bd>300)continue;const dot=mk('circle',{cx:x(best.distance).toFixed(1),cy:y(best.altitude).toFixed(1),r:4.5,class:'profile-waypoint'});
      if(c.name)dot.append(mk('title',{},c.name));svg.append(dot);}
    svg.append(mk('text',{x:left,y:H-7,class:'profile-axis'},'0'),mk('text',{x:W-right,y:H-7,'text-anchor':'end',class:'profile-axis'},formatDistance(total)));
    // Scrubbing: a cursor on the chart and a dot at the same place on the route (2D and 3D maps).
    const cursor=mk('g',{class:'profile-cursor',visibility:'hidden'}),cline=mk('line',{y1:top,y2:H-bottom}),cdot=mk('circle',{r:6}),ctext=mk('text',{y:top+2});cursor.append(cline,cdot,ctext);svg.append(cursor);
    const at=d=>{if(d<=s[0].distance)return s[0];if(d>=s.at(-1).distance)return s.at(-1);d=Math.max(0,Math.min(total,d));let i=1;while(i<s.length-1&&s[i].distance<d)i++;const a=s[i-1],b=s[i],t=(d-a.distance)/((b.distance-a.distance)||1);
      return {distance:d,altitude:a.altitude+(b.altitude-a.altitude)*t,lat:a.lat+(b.lat-a.lat)*t,lng:a.lng+(b.lng-a.lng)*t};};
    let current=0;
    const show=d=>{const p=at(d);current=p.distance;const cx=x(p.distance),cy=y(p.altitude);cursor.setAttribute('visibility','visible');cline.setAttribute('x1',cx);cline.setAttribute('x2',cx);cdot.setAttribute('cx',cx);cdot.setAttribute('cy',cy);
      ctext.textContent=`${formatDistance(p.distance)} · ${formatElevation(p.altitude)}`;ctext.setAttribute('x',cx);ctext.setAttribute('text-anchor',cx>W-110?'end':cx<left+110?'start':'middle');
      svg.setAttribute('aria-valuenow',String(Math.round(p.distance)));svg.setAttribute('aria-valuetext',ctext.textContent);
      window.dispatchEvent(new CustomEvent('profilecursor',{detail:{lat:p.lat,lng:p.lng}}));};
    const fromEvent=e=>{const r=svg.getBoundingClientRect(),vx=(e.clientX-r.left)/r.width*W;return (vx-left)/(W-left-right)*total;};
    svg.addEventListener('pointerdown',e=>{if(!e.isPrimary||e.button!==0)return;svg.setPointerCapture(e.pointerId);show(fromEvent(e));});
    svg.addEventListener('pointermove',e=>{if(e.isPrimary&&e.buttons===1&&svg.hasPointerCapture(e.pointerId))show(fromEvent(e));});
    svg.addEventListener('keydown',e=>{const k={ArrowRight:1,ArrowUp:1,ArrowLeft:-1,ArrowDown:-1}[e.key];if(e.key==='Home'||e.key==='End'){e.preventDefault();return show(e.key==='Home'?0:total);}if(!k)return;e.preventDefault();show(current+k*total/(e.shiftKey?10:100));});
    return el('div',{},svg,el('p',{className:'profile-summary',textContent:`↑ ${formatElevation(v.gain)} climb · ↓ ${formatElevation(v.loss)} descent · ${Math.round(elevationValue(v.min)).toLocaleString()}–${Math.round(elevationValue(v.max)).toLocaleString()} ${elevationUnit()}`}));
  }


  // ---- Navigate: live position against the open route ----
  let watch=null,me=null,accuracyRing=null,lastFix=null,followMap=true,followGeneration=0,findTimer,permissionTimer;
  // Following your position stops when you move the map, or when the app shows you something else (a route, a search
  // result): otherwise the next GPS fix pans straight back to you and the route is left off screen.
  // Any move you make yourself counts (pan, pinch, double-tap zoom: MapLibre marks those with the touch or mouse event).
  map.on('dragstart',()=>{followMap=false;});map._ml.on('movestart',e=>{if(e.originalEvent)followMap=false;});window.addEventListener('map-focus',()=>{followMap=false;});
  // Where to turn location on, for the device and browser in use: the Route Crafter iPhone app, iPhone/iPad browsers
  // (which need the phone's permission as well as the site's), Android, a Mac's Safari, or a computer browser.
  function locationHelp(blocked){const ua=navigator.userAgent,ipad=/iPad/.test(ua)||(/Macintosh/.test(ua)&&navigator.maxTouchPoints>1),ios=ipad||/iPhone|iPod/.test(ua),device=ipad?'iPad':'iPhone';
    if(embedded)return blocked?'Allow location in Settings › Apps › Route Crafter':'No location yet';
    if(ios){const app=/CriOS/.test(ua)?'Chrome':/FxiOS/.test(ua)?'Firefox':/EdgiOS/.test(ua)?'Edge':null,where=app?`${device} Settings › Apps › ${app} › Location › While Using the App`:`${device} Settings › Privacy & Security › Location Services › Safari Websites › While Using the App`;
      return `${blocked?'Location is blocked.':'No location yet.'} Turn on Location Services, then ${where}. Then close and reopen ${app||'Safari'}, tap ⌖ and choose Allow.`;}
    if(/Android/.test(ua))return blocked?'Location is blocked for this site':'No location yet. Turn on Location in your phone’s quick settings, then tap ⌖ again.';
    if(/Macintosh/.test(ua)&&/Safari\//.test(ua)&&!/Chrome|Chromium|Edg|Firefox/.test(ua))return blocked?'Location is blocked for this site':'No location yet';
    return blocked?'Location is blocked for this site':'No location yet';}
  function setFollow(on){
    if(on&&!navigator.geolocation)return toast('Location is unavailable in this browser.');
    if(on&&watch===null){followMap=true;navLast=null;const generation=++followGeneration,current=()=>generation===followGeneration;
      // A quick, coarse first fix (a recent cached one is fine) centres the map in seconds; the precise watch then takes
      // over. Phone browsers can take long over the first precise fix, or fail it, so no failure is silent.
      // Only a refusal stops it. iPhones often answer "unavailable" while GPS warms up; the watch keeps going, and if no fix
      // has come after 8 s the help below says what to check.
      const failed=e=>{if(!current()||e.code!==1)return;toast(locationHelp(true));setFollow(false);};
      toast('Finding your location…');
      // A blocked browser can stay silent on iPhone (no prompt, no error), so ask the browser up front when it can say.
      // Its answer is trusted only if no position arrives within 3 s, and never in the iPhone app, whose web view can say
      // "denied" before iOS has even asked (a real refusal still arrives as an error there).
      if(!embedded)navigator.permissions?.query({name:'geolocation'}).then(s=>{if(current()&&s.state==='denied')permissionTimer=setTimeout(()=>{if(current()&&!lastFix){toast(locationHelp(true));setFollow(false);}},3000);}).catch(()=>{});
      findTimer=setTimeout(()=>{if(current()&&!lastFix)toast(locationHelp(false));},8000);
      navigator.geolocation.getCurrentPosition(p=>{if(current()&&!lastFix)onFix(p);},failed,{enableHighAccuracy:false,maximumAge:120000,timeout:10000});
      watch=navigator.geolocation.watchPosition(p=>{if(current()){clearTimeout(findTimer);onFix(p);}},failed,{enableHighAccuracy:true,maximumAge:5000,timeout:30000});}
    if(!on&&watch!==null){followGeneration++;clearTimeout(findTimer);clearTimeout(permissionTimer);navigator.geolocation.clearWatch(watch);watch=null;me?.remove();accuracyRing?.remove();me=accuracyRing=null;lastFix=null;}
    $('nav-follow').setAttribute('aria-pressed',String(on));$('nav-follow').textContent=on?'■ Stop showing my location':'⌖ Show my location';
    $('locate').classList.toggle('active',on);updateNav();
    syncAwake();if(!on)window.dispatchEvent(new CustomEvent('myposition',{detail:null}));
  }
  // In the iPhone app, keep the screen on while Navigate is open and showing your position (the phone would lock mid-hike).
  function syncAwake(){if(embedded)native({type:'awake',on:watch!==null&&page==='activities'});}
  // #navigate and #new-route (the app's Navigate and Create route quick actions, or bookmarks): open Navigate with your
  // position, or start a new route.
  // #hike/<id>: the iPhone app opens a hike it just uploaded (after Finish) on its page.
  const openHike=async id=>{
    try{
      await ctx.refresh();
      const item=ctx.getActivities?.().find(a=>a.id===id)||await ctx.api('activities/'+id);
      window.dispatchEvent(new CustomEvent('open-detail',{detail:{item,activity:true,fit:deepLinkFit(window.firstMap?.pending)}}));
    }catch(e){toast(e.message);}
  };
  const fromHash=(initial=false)=>{
    const h=location.hash,hike=h.match(/^#hike\/([a-zA-Z0-9_-]{1,100})$/);
    if(!hike&&h!=='#navigate'&&h!=='#new-route')return;
    history.replaceState(null,'',location.pathname+location.search);
    if(hike)return openHike(hike[1]);
    if(h==='#new-route')return createActions.route();
    if(noRecording())return;
    open('activities');
    const launch=window.firstMap;
    const followAfterReveal=()=>{if(page==='activities')setFollow(true);};
    if(initial&&launch){
      // A previously granted location can position Navigate before reveal. Ask for new access in the visible page.
      return (async()=>{
        const permission=launch.pending&&await navigator.permissions?.query({name:'geolocation'}).catch(()=>null);
        if(page!=='activities')return;
        if(permission?.state!=='granted'){
          (launch.uncovered||launch.revealed).then(followAfterReveal);
          return;
        }
        setFollow(true);
        if(watch!==null&&!lastFix){
          await new Promise(resolve=>{
            const done=()=>{window.removeEventListener('myposition',done);resolve();};
            window.addEventListener('myposition',done);
            launch.revealed.then(done);
          });
        }
      })();
    }
    setFollow(true);
  };
  window.addEventListener('hashchange',()=>fromHash());
  // Centre a point in the map area the sheet leaves visible: above the half/peek sheet on phones, right of the panel on desktop.
  function aboveSheet(ll,zoom=map.getZoom()){const off=state==='closed'?[0,0]:desktop.matches?[-(panelRight()-12)/2,0]:[0,state==='full'?0:(parseFloat(document.body.style.getPropertyValue('--sheet-visible'))||0)/2];return off[0]||off[1]?map.unproject(map.project(ll,zoom).add(off),zoom):L.latLng(ll);}
  function onFix(p){
    lastFix={lat:p.coords.latitude,lng:p.coords.longitude,accuracy:p.coords.accuracy,at:Number.isFinite(p.timestamp)?p.timestamp:null};
    window.dispatchEvent(new CustomEvent('myposition',{detail:lastFix}));
    const ll=[lastFix.lat,lastFix.lng];
    if(!me&&$('toast').textContent==='Finding your location…')$('toast').hidden=true;
    if(!me){accuracyRing=L.circle(ll,{radius:lastFix.accuracy,className:'me-accuracy',interactive:false}).addTo(map);me=L.marker(ll,{interactive:false,keyboard:false,zIndexOffset:1000,icon:L.divIcon({className:'me-marker',html:'<span class="me-dot"></span>',iconSize:[22,22],iconAnchor:[11,11]})}).addTo(map);if(followMap){const z=Math.max(map.getZoom(),15);map.setView(aboveSheet(ll,z),z);}}
    else{me.setLatLng(ll);accuracyRing.setLatLng(ll,lastFix.accuracy);if(followMap)map.panTo(aboveSheet(ll),{animate:true});}
    updateNav();
  }
  $('nav-follow').onclick=()=>setFollow(watch===null);
  // Back on the map during a hike (the app's Record screen closed): centre on you, so the live track shows.
  window.addEventListener('hikefocus',()=>{if(document.body.classList.contains('recording'))$('locate').onclick();});
  $('locate').onclick=()=>{if(watch!==null){followMap=true;if(lastFix){const z=Math.max(map.getZoom(),15);map.setView(aboveSheet([lastFix.lat,lastFix.lng],z),z);}return;}setFollow(true);};
  // The last match (metres along the route + the fix) is tracked on every fix, even with Navigate hidden,
  // so an out-and-back return leg is still recognised when the panel is reopened. The DOM is only touched on Navigate.
  let navIndex=null,navLast=null,homeIndex=null,homeKey=null;
  // Record → choose a route to track: your saved routes (with a line), newest first. Picking one opens it, as Track on
  // its details page does. Not while recording (the hike is tied to the route it started with).
  $('nav-pick').onclick=()=>pickTrackRoute();
  function recordingLockReason(){return document.body.matches('.recording,.pending-recording')?'Finish or upload your current recording.':'';}
  const trackLocked=()=>{const reason=recordingLockReason();if(reason)toast(reason);return !!reason;};
  new MutationObserver(()=>document.querySelector('[data-track-action]')?.dispatchEvent(new Event('track-state')))
    .observe(document.body,{attributes:true,attributeFilter:['class']});
  // Where you are, for the closest routes first: the last GPS fix, else a quick fix if location is already allowed
  // (never a new permission prompt from here), else the middle of the map.
  async function whereAmI(){if(lastFix)return {...lastFix,gps:true};
    try{const perm=await navigator.permissions?.query({name:'geolocation'});
      if(perm?.state==='granted'){const p=await new Promise((ok,no)=>navigator.geolocation.getCurrentPosition(ok,no,{maximumAge:300000,timeout:3000,enableHighAccuracy:false}));return {lat:p.coords.latitude,lng:p.coords.longitude,gps:true};}}catch{}
    const c=map.getCenter();return {lat:c.lat,lng:c.lng,gps:false};}
  // How far a route is from a place: its nearest point (every few hundred points is plenty for sorting).
  const routeAway=(r,at)=>{const pts=r.points,step=Math.max(1,Math.floor(pts.length/400));let best=Infinity;
    for(let i=0;i<pts.length;i+=step)best=Math.min(best,distance([at,pts[i]]));return Math.min(best,distance([at,pts.at(-1)]));};
  async function pickTrackRoute(){
    if(trackLocked())return;closePick?.();
    // Finding you can take a moment: leaving the page (or tapping again) meanwhile calls it off.
    let off=false;const wait=closePick=()=>{off=true;if(closePick===wait)closePick=null;};
    const at=await whereAmI();if(off)return;closePick=null;
    const current=ctx.recordingRoute(),routes=ctx.getRoutes().filter(r=>r.points?.length>1&&!r.draft).map(r=>({r,away:routeAway(r,at)})).sort((a,b)=>a.away-b.away);
    const backdrop=el('div',{className:'share-backdrop'}),pane=el('div',{className:'share-pane',role:'dialog'});pane.setAttribute('aria-label','Choose a route to track');
    const shut=closePick=()=>{if(closePick!==shut)return;closePick=null;pane.classList.remove('open');backdrop.classList.remove('open');setTimeout(()=>{pane.remove();backdrop.remove();},320);document.removeEventListener('keydown',esc,true);};
    const esc=e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();shut();}};document.addEventListener('keydown',esc,true);backdrop.onclick=shut;
    const rows=routes.map(({r,away})=>{const b=el('button',{type:'button',className:'pick-row'+(r.id===current?.id?' current':'')},
      el('i',{className:'nav-swatch'}),el('span',{},el('b',{textContent:r.name}),el('small',{textContent:`${formatDistance(r.distance||distance(r.points))} · ${away<100?(at.gps?'you are on it':'here'):formatDistance(away)+' away'}`})));
      b.querySelector('.nav-swatch').style.background=r.color||'';b.querySelector('.nav-swatch').setAttribute('aria-hidden','true');
      b.onclick=async()=>{shut();if(trackLocked())return;if(await ctx.openItem(r,false)){ctx.setFreeHike(false);open('activities',{track:true});setFollow(true);}};return b;});
    rows.unshift(el('button',{type:'button',className:'pick-row',textContent:'Free hike',onclick:()=>{shut();if(trackLocked())return;ctx.setFreeHike(true);navLast=null;updateNav();}}));
    const close=el('button',{type:'button',className:'icon-button share-close',textContent:'×',onclick:shut});close.setAttribute('aria-label','Close');
    pane.append(el('div',{className:'share-grip'}),el('div',{className:'share-head'},el('h3',{textContent:'Choose a hike'}),el('small',{className:'pick-where',textContent:at.gps?'Closest to you first':'Closest to the map’s centre first'}),close),el('div',{className:'pick-list'},...rows));
    document.body.append(backdrop,pane);requestAnimationFrame(()=>requestAnimationFrame(()=>{if(closePick!==shut)return;backdrop.classList.add('open');pane.classList.add('open');}));
  }
  function navMatch(d){
    if(!lastFix||d.points.length<2)return null;
    // A new array with the same geometry (e.g. the normalized copy after Save) keeps progress; changed geometry resets it.
    if(!sameRoute(navIndex,d.points)){
      const next=routeIndex(d.points);
      if(next.key!==navIndex?.key){navLast=null;homeKey=null;homeIndex=null;}
      navIndex=next;
    }
    const turn=returnLeg?.routeId===nativeRouteId(d)?returnLeg?.turnaround:null,key=turn?`${turn.lat},${turn.lng},${turn.fraction??''}`:null;
    if(homeKey!==key){homeIndex=turn?returnLegIndex(navIndex,turn,homeIndex?null:navLast):null;homeKey=key;navLast=null;}
    const m=matchRoute(homeIndex||navIndex,lastFix,navLast,lastFix.accuracy);
    if(m.offRoute<=1000)navLast={along:m.along,fix:lastFix};
    return {...m,returning:!!homeIndex};
  }
  function updateNav(){
    const d=ctx.recordingRoute(returnLeg?.routeId),has=!!d,m=d?navMatch(d):null;
    if(page!=='activities')return;
    const remaining=$('nav-remaining'),off=$('nav-offroute');
    const pairedOnly=!!watchRecording&&!m?.returning;
    $('nav-route').hidden=!!watchRecording;
    $('nav-far').hidden=!!watchRecording||!(m?.offRoute>5000);
    $('nav-route').classList.toggle('none',!has);$('nav-route-kicker').hidden=!has;
    $('nav-route-name').textContent=has?d.name:'Free hike';
    const away=m?.offRoute>1000,warn=m&&m.offRoute>Math.max(60,lastFix.accuracy*1.5);
    const length=m?(away?navIndex.total:m.remaining):has?d.distance||distance(d.points):null;
    remaining.parentElement.hidden=!Number.isFinite(length);
    if(!remaining.parentElement.hidden){
      remaining.textContent=formatDistance(length);
      remaining.nextElementSibling.textContent=!m||away?'Route length':'Remaining';
    }
    off.parentElement.hidden=!Number.isFinite(m?.offRoute);
    if(!off.parentElement.hidden){
      off.textContent=formatLength(m.offRoute);
      off.nextElementSibling.textContent=away?'To route':warn?'⚠ Off route':'From route';
      off.parentElement.classList.toggle('warn',!!warn);
    }
    const accuracy=$('nav-accuracy');
    accuracy.parentElement.hidden=!Number.isFinite(lastFix?.accuracy);
    if(!accuracy.parentElement.hidden)accuracy.textContent='±'+formatElevation(lastFix.accuracy);
    $('nav-stats').hidden=pairedOnly||[remaining,off,accuracy].every(n=>n.parentElement.hidden);
  }
  // Fit-to-route only when there is a route to fit (the locate button already finds you).
  window.addEventListener('routechange',()=>{
    $('north').hidden=!ctx.getDoc().points.length;
    if(page==='activities')updateNav();
  });
  $('north').hidden=!ctx.getDoc().points.length;

  installKeys({open,setMode:ctx.setMode,tools,toast});
  setState('closed');
  return {open,close,refreshDetailPace,openInitialPage:()=>fromHash(true)};
}
