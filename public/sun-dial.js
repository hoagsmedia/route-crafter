// The sun slider in 3D: drag through the hike's day and the light, sky and mountain shadows follow (sunlight.js). The day
// is the open route's hike start, or today; the clock is the local time where the map is.
import {sunPosition,daylight} from './sun-position.js';
import {localInstants,localMinute} from './schedule.js';
const TRACK=[[-6,'#5563a8'],[1,'#e58a8c'],[6,'#ffd48a'],[15,'#a9d3ef']];// slider colours by the sun's height
const SWEEP=3400,TICKS=600;// the opening sunrise, ms; slider steps
const DRAPED=new Set(['line','fill','raster','hillshade','background','color-relief','fill-extrusion']),OURS=new Set(['route','route-hit','viewed','saved','history','overlay-hit']);
const rgb=h=>[1,3,5].map(i=>parseInt(h.slice(i,i+2),16));
/** The slider track's colour at a sun height. */
export function trackColor(e){
  let i=0;while(i<TRACK.length-2&&TRACK[i+1][0]<e)i++;
  const [a,from]=TRACK[i],[b,to]=TRACK[i+1],t=Math.max(0,Math.min(1,(e-a)/(b-a))),f=rgb(from),g=rgb(to);
  return `rgb(${f.map((v,k)=>Math.round(v+(g[k]-v)*t)).join(',')})`;
}
/** The day the slider covers at a place: {from, to, zone, planned} in epoch ms. `hike`: its start (ISO), if there is one. */
export function sunDay(hike,lat,lng,now=Date.now(),zoneAt=globalThis.tzlookup){
  let zone;try{zone=zoneAt(lat,lng);}catch{}zone||='UTC';
  const planned=Date.parse(hike||''),day=localMinute(Number.isFinite(planned)?planned:now,zone).slice(0,10);
  const noon=Date.parse(localInstants(day+'T12:00',zone)[0]||day+'T12:00Z');
  return {...daylight(noon,lat,lng),zone,planned:Number.isFinite(planned)?planned:null};
}

/** Slider position (0–1) ↔ time. Dawn and dusk, when the light changes fastest, get about four times the room of midday. */
export function dayScale({from,to},lat,lng,steps=240){
  const at=[0];for(let i=1;i<=steps;i++){const e=sunPosition(from+(to-from)*(i-.5)/steps,lat,lng).elevation;at.push(at[i-1]+1+3*Math.exp(-((e/9)**2)));}
  const total=at[steps];
  return {time(p){const w=Math.max(0,Math.min(1,p))*total;let i=1;while(i<steps&&at[i]<w)i++;return from+(to-from)*(i-1+(w-at[i-1])/(at[i]-at[i-1]))/steps;},
    position(t){const x=Math.max(0,Math.min(steps,(t-from)/(to-from)*steps)),i=Math.min(steps-1,Math.floor(x));return (at[i]+(at[i+1]-at[i])*(x-i))/total;}};
}

export function installSun({getScene,hikeDate,imagery,skyNow,toast,onLight=()=>{}}){
  const button=document.getElementById('sun-button'),dial=document.getElementById('sun-dial'),input=document.getElementById('sun-time'),clock=document.getElementById('sun-clock');
  let on=false,scene=null,light=null,day=null,at=0,place=null,sweep=0,shades=[],starting=0,giveUp=0;
  const allowed=()=>!document.body.classList.contains('night');
  const center=()=>{const c=scene.getCenter();return {lat:c.lat,lng:((c.lng+180)%360+360)%360-180};};
  function show(){
    if(!day||!light)return;
    const {lat,lng}=place,s=sunPosition(at,lat,lng);
    light.set({...s,morning:at<day.noon});
    input.value=Math.round(day.scale.position(at)*TICKS);
    const time=new Date(at).toLocaleTimeString([],{timeZone:day.zone,hour:'numeric',minute:'2-digit'}),date=new Date(at).toLocaleDateString([],{timeZone:day.zone,month:'short',day:'numeric'});
    const text=date+', '+time;if(clock.value!==text){clock.value=text;input.setAttribute('aria-valuetext',text);}
  }
  // The day's range where the map is now. The chosen time of day is kept.
  function plan(){
    const next=center(),hike=hikeDate(),key=hike||'';
    if(day&&day.key===key&&Math.hypot(next.lat-place.lat,next.lng-place.lng)<.3)return false;
    const kept=day?(at-day.from)/(day.to-day.from):null;
    place=next;day={...sunDay(hike,next.lat,next.lng),key};day.scale=dayScale(day,next.lat,next.lng);
    if(kept!==null)at=day.from+kept*(day.to-day.from);
    const stops=[];for(let i=0;i<=24;i++)stops.push(trackColor(sunPosition(day.scale.time(i/24),next.lat,next.lng).elevation));
    dial.style.setProperty('--day',`linear-gradient(90deg,${stops.join(',')})`);
    return true;
  }
  const still=()=>{cancelAnimationFrame(sweep);sweep=0;};
  // It opens with that day's sunrise, up to the hike's start (or a low morning sun), then stays there.
  function open(){
    const rise=e=>{let t=day.from;while(t<day.noon&&sunPosition(t,place.lat,place.lng).elevation<e)t+=120000;return t;};
    const first=rise(-4),low=rise(9),goal=day.planned>low&&day.planned<day.to?day.planned:low;
    if(matchMedia('(prefers-reduced-motion: reduce)').matches){at=goal;show();return;}
    at=first;show();const started=performance.now();let from=0;
    const step=now=>{if(!light)return;
      if(!light.ready){if(now-started<13000)sweep=requestAnimationFrame(step);return;}// the ground's shape first
      from||=now;const k=Math.min(1,(now-from)/SWEEP),e=k<.5?2*k*k:1-(2-2*k)**2/2;at=first+(goal-first)*e;show();sweep=k<1?requestAnimationFrame(step):0;};
    sweep=requestAnimationFrame(step);
  }
  // Bridge decks and road ends are added to the map as you move: kept under the light like the rest of the ground.
  function settle(){
    if(!light||!scene.getLayer('sunlight'))return;
    let above=false;
    for(const id of scene.getLayersOrder()){if(id==='sunlight')above=true;else if(above&&scene.getLayer(id)?.source==='structures-3d')scene.moveLayer(id,'sunlight');}
  }
  const moved=()=>{if(plan()||!sweep)show();};
  async function attach(next){
    const turn=++starting,{sunlight}=await import('./sunlight.js').catch(()=>({}));
    if(turn!==starting||!on||getScene()!==next)return;
    if(!sunlight){off();return;}
    scene=next;light=sunlight(scene,{paper:()=>!imagery(),dark:()=>document.body.classList.contains('dark')&&!imagery()});
    // The map's own fixed shading and sky step aside.
    shades=['hillshade','relief-shade'].filter(id=>scene.getLayer(id)&&scene.getLayoutProperty(id,'visibility')!=='none');
    for(const id of shades)scene.setLayoutProperty(id,'visibility','none');
    scene.setSky(undefined);
    const layers=scene.getStyle().layers,last=layers.findLastIndex(l=>DRAPED.has(l.type)&&!OURS.has(l.id)&&l.source!=='structures-3d');
    scene.addLayer(light.layer,layers[last+1]?.id);
    if(light.failed){off();return;}
    onLight(true);settle();scene.on('idle',settle);scene.on('moveend',moved);
    const fresh=!day;plan();dial.hidden=false;
    // Without the ground's heights there is nothing to light: back to the plain map.
    const mine=light;clearTimeout(giveUp);giveUp=setTimeout(()=>{if(light===mine&&!light.ready){off();toast('No elevation for sunlight here. Check your connection.');}},12000);
    if(fresh)open();else show();
  }
  function detach(){
    starting++;still();clearTimeout(giveUp);dial.hidden=true;if(!light)return;
    const was=scene;scene=null;const l=light;light=null;if(!on)onLight(false);
    was.off('idle',settle);was.off('moveend',moved);
    if(getScene()!==was)return;// the 3D map is closed: nothing to put back
    l.remove();for(const id of shades)if(was.getLayer(id))was.setLayoutProperty(id,'visibility','visible');
    was.setSky(skyNow());
  }
  function sync(){button.hidden=!allowed();button.setAttribute('aria-pressed',String(on));button.classList.toggle('active',on);button.setAttribute('aria-label',on?'Hide sunlight':'Show sunlight');}
  function off(){on=false;day=null;sync();detach();}
  button.onclick=()=>{if(on)return off();on=true;sync();const s=getScene();if(s)attach(s);};
  input.addEventListener('input',()=>{still();if(!day)return;at=day.scale.time(input.value/TICKS);show();});
  window.addEventListener('terrain-scene',e=>{detach();if(on&&e.detail&&allowed())attach(e.detail);});
  // Red night mode keeps its own dark sky; other appearance changes reopen the 3D map (terrain-tools.js), or change its sky.
  window.addEventListener('themechange',()=>{if(on&&!allowed())off();else{sync();if(light)scene.setSky(undefined);}});
  sync();
  return {/** The hike date may have changed. */refresh(){if(light&&plan())show();}};
}
