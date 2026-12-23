// The layer panel's imagery date switch: Base (the chosen basemap alone), Recent (the last 30 days of Sentinel-2, as it
// is) or Hike Season (the snow that usually lies there around the open route's hike start, or
// today: public/season-window.js for the dates, snow.js for the painting), painted on the
// chosen map: on the photos of Satellite and Hybrid, or under the lines and names of Topo. It lies under the route in 2D and 3D, with a small badge saying which weeks it shows, since it is not live.
import {seasonWindow,recentWindow} from './season-window.js';
import {installSnow,snowTiles,snowOn,watchSnow,retrySnow,warmSnow,snowIn,SNOW_ZOOM,SNOW_CREDIT} from './snow.js';

const KEY='route-crafter-imagery-date',MODES=['base','recent','season'];
const localDay=(d=new Date())=>`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
// ?s= follows SEASON_STYLE in lib/season-imagery.mjs, so browsers drop tiles drawn the old way.
const tilesFor=key=>`${location.origin}/api/season-tile/${key}/{z}/{x}/{y}.webp?s=raw1`;

/** `hikeDate()`: the open route's hike start (ISO time) or nothing. `tools()`: the map tools, once loaded (for 3D).
 *  `ground()`: what the 2D base map is: 'photo', 'map' (the vector maps) or 'paper' (map tiles). */
export function installSeason(map,{hikeDate,tools,ground}){
  let mode=MODES.includes(localStorage.getItem(KEY))?localStorage.getItem(KEY):'base',shown=null,under=null,layer=null,going=null,retry=0;
  const badge=document.getElementById('season-badge'),buttons=[...document.querySelectorAll('[data-season]')];
  const pane=map.getPane('season')||map.createPane('season');pane.style.zIndex=250;pane.style.pointerEvents='none';
  // Between the vector maps' ground and their water, lines and names (lmap.js, StyleLayers).
  const low=map.getPane('season-ground')||map.createPane('season-ground');low.style.zIndex=map.groundZ;low.style.pointerEvents='none';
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
    // How the snow is drawn depends on the base map and dark mode: drawn anew when they change.
    const kind=ground(),on=snowOn(kind,document.body.classList.contains('dark'));if(key===shown&&(w?.kind!=='season'||on===under))return;
    const same=key===shown;shown=key;under=on;if(!same)watchSnow(w?.kind==='season'?key:null);
    // 2D: the new layer fades in over the old, which then leaves.
    const old=layer;layer=null;
    if(w?.kind==='season'){
      installSnow(L.gl);
      layer=L.tileLayer(snowTiles(key,false,on),{pane:kind==='map'?'season-ground':'season',darkable:false,minZoom:SNOW_ZOOM[0],maxNativeZoom:SNOW_ZOOM[1],maxZoom:19,attribution:SNOW_CREDIT}).addTo(map);
    }else if(key){layer=L.tileLayer(tilesFor(key),{pane:'season',minZoom:8,maxNativeZoom:14,maxZoom:19,opacity:0,className:'season-tiles',attribution:'Sentinel-2: Copernicus (ESA) via Microsoft Planetary Computer'}).addTo(map);
      requestAnimationFrame(()=>layer?.setOpacity(1));}
    if(old){old.setOpacity(0);setTimeout(()=>old.remove(),320);}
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
