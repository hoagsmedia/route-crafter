// The layer panel's imagery date switch: Base (the chosen basemap alone), Recent (the last 30 days of Sentinel-2, as it
// is) or Hike Season (sharp aerial photos with the snow that usually lies there around the open route's hike start, or
// today: public/season-window.js for the dates, snow.js for the painting). It lies over the base map and under the route
// in 2D and 3D, with a small badge saying which weeks it shows, since it is not live.
import {seasonWindow,recentWindow} from './season-window.js';
import {installSnow,snowTiles,watchSnow,retrySnow,warmSnow,snowIn,SNOW_ZOOM,SNOW_CREDIT} from './snow.js';

const KEY='route-crafter-imagery-date',MODES=['base','recent','season'];
const localDay=(d=new Date())=>`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
// ?s= follows SEASON_STYLE in lib/season-imagery.mjs, so browsers drop tiles drawn the old way.
const tilesFor=key=>`${location.origin}/api/season-tile/${key}/{z}/{x}/{y}.webp?s=raw1`;

/** `hikeDate()`: the open route's hike start (ISO time) or nothing. `tools()`: the map tools, once loaded (for 3D).
 *  For the 2D map: `ground()` makes the aerial photo layers and `trails()` the trail lines drawn over photos; `imagery()`:
 *  whether the base map is photos already. */
export function installSeason(map,{hikeDate,tools,ground,trails,imagery}){
  let mode=MODES.includes(localStorage.getItem(KEY))?localStorage.getItem(KEY):'base',shown=null,under=null,layer=null,extras=[],going=null,retry=0;
  const badge=document.getElementById('season-badge'),buttons=[...document.querySelectorAll('[data-season]')];
  const pane=map.getPane('season')||map.createPane('season');pane.style.zIndex=250;pane.style.pointerEvents='none';
  function windowFor(){const today=localDay();
    if(mode==='recent')return recentWindow(today);
    if(mode==='season'){const planned=hikeDate();return {...seasonWindow(planned&&Number.isFinite(Date.parse(planned))?planned:today,today),fromToday:!planned};}
    return null;}
  function say(w){
    if(!badge)return;badge.hidden=!w;if(!w)return;
    const s=w.kind==='season'&&going?.key===w.key?going:null,b=s&&map.getBounds(),here=s&&!s.loading?snowIn(w.key,{west:b.getWest(),south:b.getSouth(),east:b.getEast(),north:b.getNorth()}):null;
    badge.textContent=s?.failed&&!s.loading?'Snow didn’t load. Trying again.':s?.loading?'Loading snow…':(here&&!here.snow?w.label.replace('Typical snow','Usually no snow'):w.label)+(w.fromToday?' · no hike date':'')+(here?.unseen?' · stripes: never seen clearly':'');}
  map.on('moveend',()=>mode==='season'&&say(windowFor()));
  // Snow that failed to load is asked for again after a while; until then the photo stays plain and the badge says why.
  window.addEventListener('snow-status',e=>{going=e.detail;say(windowFor());
    if(!going.failed||going.loading||retry)return;
    retry=setTimeout(()=>{retry=0;if(mode!=='season')return;retrySnow();try{layer&&map._ml.refreshTiles(layer._id);}catch{}tools()?.retrySeason?.();},15000);});
  function refresh(){
    const w=windowFor(),key=w?.key||null;
    for(const b of buttons){const on=b.dataset.season===mode;b.classList.toggle('selected',on);b.setAttribute('aria-checked',String(on));b.tabIndex=on?0:-1;}
    say(w);
    // What goes under the snow in 2D depends on the base map: rebuilt when that changes between photos and maps.
    const photos=imagery();if(key===shown&&(w?.kind!=='season'||photos===under))return;
    const same=key===shown;shown=key;under=photos;if(!same)watchSnow(w?.kind==='season'?key:null);
    // 2D: the new layer fades in over the old, which then leaves.
    const old=layer,had=extras;layer=null;extras=[];
    if(w?.kind==='season'){
      installSnow(L.gl);
      // The photos show at once, sharp; the snow lands on them as it is painted.
      if(!photos)extras=[...ground(),trails()];
      for(const l of extras.slice(0,-1)){l.options.pane='season';l.addTo(map);}
      layer=L.tileLayer(snowTiles(key),{pane:'season',darkable:false,minZoom:SNOW_ZOOM[0],maxNativeZoom:SNOW_ZOOM[1],maxZoom:19,attribution:SNOW_CREDIT}).addTo(map);
      extras.at(-1)?.addTo(map);
    }else if(key){layer=L.tileLayer(tilesFor(key),{pane:'season',minZoom:8,maxNativeZoom:14,maxZoom:19,opacity:0,className:'season-tiles',attribution:'Sentinel-2: Copernicus (ESA) via Microsoft Planetary Computer'}).addTo(map);
      requestAnimationFrame(()=>layer?.setOpacity(1));}
    if(old){old.setOpacity(0);setTimeout(()=>{old.remove();for(const l of had)l.remove();},320);}
    if(!same)tools()?.setSeason?.(!key?null:w.kind==='season'?{snow:key}:{tiles:tilesFor(key)});
  }
  buttons.forEach((b,i)=>{b.onclick=()=>{mode=b.dataset.season;try{localStorage.setItem(KEY,mode);}catch{}refresh();};
    b.onkeydown=e=>{const step={ArrowLeft:-1,ArrowUp:-1,ArrowRight:1,ArrowDown:1}[e.key];if(!step)return;e.preventDefault();const next=buttons[(i+step+buttons.length)%buttons.length];next.focus();next.click();};});
  // Opening Map layers in the lower 48, close enough in for snow to be drawn: its first snow is asked for already.
  document.getElementById('layers-button')?.addEventListener('click',()=>{const c=map.getCenter(),planned=hikeDate(),w=seasonWindow(planned&&Number.isFinite(Date.parse(planned))?planned:localDay(),localDay());
    if(w&&map.getZoom()>=9&&c.lat>24&&c.lat<50&&c.lng>-126&&c.lng<-66)warmSnow(w.key,c.lat,c.lng);});
  refresh();
  // The hike date or the day can change under it: cheap to check, so on every route render and once an hour.
  setInterval(refresh,3600000);
  return {refresh};
}
