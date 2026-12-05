// MapLibre requests these draped rasters on both maps. Adjacent tiles share weather samples.
// Interpolate the four reference temperatures at sea level before applying the pixel's DEM elevation.
import {imageData,pixelHeight} from './dem.js';
import {formatTemperature} from './units.js';
import {normalise,autoColor,autoScale,freezingElevation,freezingShift,rangeText} from './temperature-scale.js';
import {withTimeout} from './reachability.js';
import {savedReferences,serverDown} from './offline-forecast.js';

const ID='ambient-temperature',LINE='freezing-line',SCALE_KEY='route-crafter-temp-scale',MAX_Z=15,SIZE=128,MISSING=-32768,HOUR=3600000,offsets=[0,3,6,12];
let generation=0;
const stops=[[32,107,174,214,255],[46,166,216,232,225],[62,246,214,184,70],[80,230,126,102,255]];
const ramp=Array.from({length:97},(_,i)=>{
  const t=32+i/2,b=stops.findIndex(s=>s[0]>=t),lo=stops[Math.max(0,b-1)],hi=stops[b],k=(t-lo[0])/(hi[0]-lo[0]||1);
  return lo.slice(1).map((v,j)=>Math.round(v+k*(hi[j+1]-v)));
});
function keep(cache,key,value,limit){
  cache.delete(key);cache.set(key,value);
  if(cache.size>limit)cache.delete(cache.keys().next().value);
  return value;
}
const latitude=y=>Math.atan(Math.sinh(Math.PI*(1-2*y)))*180/Math.PI;
const mix=(a,b,t)=>a+(b-a)*t;

// A short queue collects MapLibre's parallel tile requests into bounded batches. Ignore cells whose
// requesting tiles left the viewport before dispatch. One batch in flight also bounds archive work.
function references(time,signal,moving,offline){
  const cache=new Map(),pending=new Map(),queue=new Set();let timer,busy=false;
  function schedule(){if(!busy&&!timer&&queue.size&&!signal.aborted)timer=setTimeout(flush,120);}
  async function flush(){
    timer=null;const batch=[],pan=moving();
    for(const cell of queue){
      cell.users=cell.users.filter(s=>!s.aborted);
      if(!cell.users.length){queue.delete(cell);pending.delete(cell.key);cell.resolve(null);continue;}
      if(pan)continue;
      queue.delete(cell);batch.push(cell);if(batch.length===16)break;
    }
    if(!batch.length){schedule();return;}
    busy=true;let refs=null,saved=false;
    if(!serverDown())try{
      // A hung batch would hold `busy` for good: no other cell would ever be asked for.
      const r=await fetch('/api/elevation-weather/grid',{method:'POST',signal:withTimeout(signal,45000),headers:{'Content-Type':'application/json'},
        body:JSON.stringify({time,cells:batch.map(c=>c.point)})});
      // The server answered (a provider failure is its nulls); the proxy's error page means it could not be reached.
      if(r.headers.get('content-type')?.includes('application/json'))refs=r.ok?(await r.json()).refs||[]:[];
    }catch{/* A failed batch leaves a gap, unless a forecast was saved for it. */}
    if(!refs&&!signal.aborted){
      window.dispatchEvent(new Event('server-check'));
      refs=await savedReferences(batch.map(c=>c.point),time).catch(()=>[]);saved=true;offline();
    }
    refs??=[];
    for(const [i,cell] of batch.entries()){
      const ref=refs[i]||null;
      // A saved reading is asked of the server again soon: live weather replaces it once the connection is back.
      if(!signal.aborted)keep(cache,cell.key,{ref,until:Date.now()+(ref&&!saved?45*60000:60000)},256);
      pending.delete(cell.key);cell.resolve(ref);
    }
    busy=false;schedule();
  }
  signal.addEventListener('abort',()=>{clearTimeout(timer);for(const c of pending.values())c.resolve(null);queue.clear();pending.clear();cache.clear();},{once:true});
  return (x,y,n,user)=>{
    x=(x+n)%n;
    const key=x/n+','+y/n,hit=cache.get(key);
    if(hit?.until>Date.now())return hit.ref;
    let c=pending.get(key);
    if(!c){
      c={key,point:{lat:Math.max(-85,Math.min(85,latitude(y/n))),lng:x/n*360-180},users:[]};
      c.promise=new Promise(r=>{c.resolve=r;});pending.set(key,c);queue.add(c);schedule();
    }
    c.users.push(user);return c.promise;
  };
}
// Each pixel's temperature (tenths of °F), kept so a tile can be recoloured when the Auto scale's range changes.
function temperatures(dem,refs,x,y,step){
  const temps=new Int16Array(SIZE*SIZE);
  const lapse=refs.find(Boolean).lapseRateFPerMeter,sea=refs.map(r=>r?r.referenceTemperatureF+lapse*r.referenceElevationMeters:0);
  const width=Math.sqrt(sea.length),row=new Float32Array(width),weights=new Float32Array(width);
  // Renormalize around missing corners. A cell with no observations stays transparent.
  for(let j=0;j<SIZE;j++){
    const v=(y%step+(j+.5)/SIZE)/step,iy=Math.floor(v)*width;
    for(let k=0;k<width;k++){
      row[k]=mix(sea[iy+k],sea[iy+k+width],v%1);
      weights[k]=mix(Number(!!refs[iy+k]),Number(!!refs[iy+k+width]),v%1);
    }
    for(let i=0;i<SIZE;i++){
      const u=(x%step+(i+.5)/SIZE)/step,ix=Math.floor(u);
      const k=j*SIZE+i,weight=mix(weights[ix],weights[ix+1],u%1);
      if(!weight){temps[k]=MISSING;continue;}
      const t=mix(row[ix],row[ix+1],u%1)/weight-lapse*pixelHeight(dem,2*i+1,2*j+1);
      temps[k]=Math.round(t*10);
    }
  }
  const known=sea.filter((_,i)=>refs[i]);
  return {temps,lapse,sea:known.reduce((a,b)=>a+b,0)/known.length};
}
// `scale` undefined: the Fixed ramp. {min,max}: Auto, against the range in view. null: Auto before that range is known (clear).
function paint(temps,scale){
  const img=new ImageData(SIZE,SIZE);
  if(scale===null)return img;
  const shades=scale&&Array.from({length:256},(_,i)=>autoColor(i/255));
  for(let k=0;k<temps.length;k++){
    if(temps[k]===MISSING)continue;
    const t=temps[k]/10;
    img.data.set(scale?shades[Math.round(normalise(t,scale.min,scale.max)*255)]:ramp[Math.max(0,Math.min(96,Math.round((t-32)*2)))],4*k);
  }
  return img;
}
// A saved forecast is just "Forecast": the connection banner says it is the one saved with an offline map.
const badge=r=>r.source==='historical_monthly_avg'?new Date(r.time).toLocaleString('en-US',{timeZone:r.timezone,month:'short'})+' avg':r.saved?'Forecast':'Live forecast';

// Trace the viewport perimeter on the ground, including bends where a pitched view meets a ridge.
// Scan the covered pixels of each visible tint tile so a narrow summit is included in the range.
function viewportRange(scene,tiles){
  const {clientWidth:w,clientHeight:h}=scene.getCanvas(),outline=[],sources=new Set();
  let min=Infinity,max=-Infinity,sea=0,seen=0,lapse;
  function ground(x,y){
    const p=scene.unproject([x*w,y*h]);if(!p||Math.abs(p.lat)>=90)return;
    outline.push([p.lng/360+.5,(1-Math.asinh(Math.tan(p.lat*Math.PI/180))/Math.PI)/2]);
  }
  for(let i=0;i<8;i++)ground(i/8,0);
  for(let i=0;i<8;i++)ground(1,i/8);
  for(let i=0;i<8;i++)ground(1-i/8,1);
  for(let i=0;i<8;i++)ground(0,1-i/8);
  for(const {canonical:{z,x,y},wrap} of scene.coveringTiles({tileSize:512,maxzoom:MAX_Z,roundZoom:true,terrain:scene.terrain})){
    const tile=tiles.get(z+'/'+x+'/'+y);if(!tile)continue;
    const n=2**z,ring=outline.map(([u,v])=>[((u-wrap)*n-x)*SIZE,(v*n-y)*SIZE]);let inView=false;
    for(let j=0;j<SIZE;j++){
      const row=j+.5,xs=[];
      for(let i=0,k=ring.length-1;i<ring.length;k=i++){
        const [ax,ay]=ring[k],[bx,by]=ring[i];
        if((ay>row)!==(by>row))xs.push(mix(ax,bx,(row-ay)/(by-ay)));
      }
      xs.sort((a,b)=>a-b);
      for(let k=0;k+1<xs.length;k+=2){
        const lo=Math.max(0,Math.ceil(xs[k]-.5)),hi=Math.min(SIZE-1,Math.floor(xs[k+1]-.5));
        let covered=false;
        for(let i=lo;i<=hi;i++){
          const t=tile.temps[j*SIZE+i];if(t===MISSING)continue;
          covered=true;min=Math.min(min,t);max=Math.max(max,t);
        }
        if(covered){sources.add(tile.badge);inView=true;}
      }
    }
    if(inView){sea+=tile.sea;seen++;lapse=tile.lapse;}
  }
  // The sea-level temperature across the view places one freezing line for it.
  return {min:min/10,max:max/10,source:[...sources].join(' / '),sea:sea/seen,lapse};
}
function temperatureTiles(gl,protocol,scene,time,display,auto){
  const controller=new AbortController(),{signal}=controller,tiles=new Map();
  // Archive cells cover much larger areas than live grids. Sharing them across high zooms
  // avoids starting another ten-year average for each short pan.
  const at=time?Date.parse(time):Date.now(),now=Date.now(),maxGridZ=time&&(at<now-HOUR||at>=now+168*HOUR)?11:13;
  let timer,failed=false,scale=auto?null:undefined,offline=false;
  const ref=references(time,signal,()=>scene.isMoving(),()=>{offline=true;});
  function update(){
    timer=null;if(signal.aborted||scene.isMoving())return;
    const {min,max,source,sea,lapse}=viewportRange(scene,tiles),known=Number.isFinite(min);
    // While tiles are still arriving the freezing line stays as it was (undefined), so a pan does not blink it.
    display(known?rangeText(min,max,formatTemperature):failed?offline?'No forecast offline':'Weather unavailable':'Loading…',source,known?freezingElevation(min,max,sea,lapse):failed?null:undefined);
    if(!auto||!known)return;
    const next=autoScale(min,max);
    if(scale&&next.min===scale.min&&next.max===scale.max)return;
    // The range in view changed: the same tiles are asked for again and recoloured from their kept temperatures.
    scale=next;scene.getSource(ID)?.setTiles([protocol+'://{z}/{x}/{y}?s='+next.min+','+next.max]);
  }
  function changed(){if(!timer&&!signal.aborted)timer=setTimeout(update,160);}
  scene.on('moveend',changed);window.addEventListener('unitschange',changed);
  gl.addProtocol(protocol,async({url},{signal:user})=>{
    signal.throwIfAborted();user.throwIfAborted();
    const key=url.slice(protocol.length+3).split('?')[0],[z,x,y]=key.split('/').map(Number);
    let tile=tiles.get(key);
    if(!tile){
      const gridZ=Math.max(2,Math.min(maxGridZ,z-2)),step=2**(z-gridZ),n=2**gridZ,gx=Math.floor(x/step),gy=Math.floor(y/step);
      try{
        // The coarsest world tiles contain several cells. At hiking zooms many tiles share four corners.
        const edge=Math.max(1,1/step),jobs=[];
        for(let j=0;j<=edge;j++)for(let i=0;i<=edge;i++)jobs.push(ref(gx+i,gy+j,n,user));
        const cells=await Promise.all(jobs);
        signal.throwIfAborted();user.throwIfAborted();
        const first=cells.find(Boolean);if(!first)throw Error('Temperature reference unavailable.');
        const dem=await imageData(z,x,y);signal.throwIfAborted();user.throwIfAborted();
        tile=keep(tiles,key,{...temperatures(dem,cells,x,y,step),badge:badge(first)},96);failed=false;changed();
      }catch(e){if(!signal.aborted&&!user.aborted){failed=true;changed();}throw e;}
    }
    if(!tile.img||tile.scale!==scale){tile.img=paint(tile.temps,scale);tile.scale=scale;}
    const data=await createImageBitmap(tile.img);
    if(signal.aborted||user.aborted){data.close();signal.throwIfAborted();user.throwIfAborted();}
    return {data};
  });
  const stop=()=>{controller.abort();clearTimeout(timer);tiles.clear();scene.off('moveend',changed);window.removeEventListener('unitschange',changed);gl.removeProtocol(protocol);};
  stop.offline=()=>offline;return stop;
}

export function installTemperature(map,getSchedule){
  const $=id=>document.getElementById(id),legend=$('temp-legend'),menu=$('temp-toggle'),toggle=$('temp-enable'),slider=$('temp-scrub');
  const chip=$('temp-mode');
  let scene=map._ml,flat=true,enabled=false,index=0,schedule,signature,stop,refresh,auto=true,freezeAt=null,freezeJob=0;
  try{auto=localStorage.getItem(SCALE_KEY)!=='fixed';}catch{}
  function display(range,source,freeze){$('temp-range').textContent=range;$('temp-source').textContent=source;if(freeze!==undefined)setFreezing(freezingShift(freezeAt,freeze));}
  // The tint sits just above the relief shading and the freezing line just above the tint: both under labels and routes.
  function order(){
    if(!stop)return;
    const shade=flat?'bm-relief-shade':scene.getLayer('relief-shade')?'relief-shade':'hillshade';
    const layers=scene.getLayersOrder(),i=layers.indexOf(shade);if(i<0)return;
    const above=layers.slice(i+1).find(id=>id!==ID&&id!==LINE);
    if(layers[i+1]!==ID)scene.moveLayer(ID,above);
    if(scene.getLayer(LINE))scene.moveLayer(LINE,above);
  }
  function clearFreezing(){
    freezeJob++;freezeAt=null;
    if(flat)map._removeStyleLayer(LINE);else if(scene.getLayer(LINE))scene.removeLayer(LINE);
    if(scene.getSource(LINE))scene.removeSource(LINE);
  }
  // One crisp contour at the elevation where the air reaches freezing (null: none in view, so none drawn).
  async function setFreezing(metres){
    if(metres===freezeAt)return;
    clearFreezing();if(metres===null||!stop)return;
    freezeAt=metres;const job=freezeJob;
    let tiles;try{tiles=(await import('./basemap.js')).isolineTiles(L.gl,metres);}catch{if(job===freezeJob)freezeAt=null;return;}
    if(job!==freezeJob||!stop)return;// switched off, moved to the other map or changed meanwhile
    scene.addSource(LINE,{type:'vector',tiles:[tiles],maxzoom:15});
    const layer={id:LINE,type:'line',source:LINE,'source-layer':'freezing',minzoom:9,filter:['==',['get','ele'],metres],paint:{'line-color':'#9fe8ff','line-width':1,'line-opacity':.9}};
    if(flat)map._addStyleLayer(layer,226);else scene.addLayer(layer);
    order();
  }
  function showScale(){
    legend.dataset.scale=auto?'auto':'fixed';chip.textContent=auto?'Auto':'Fixed';chip.setAttribute('aria-pressed',String(auto));
    chip.title=auto?'Auto scale: colours span the temperatures in view. Tap for the fixed scale.':'Fixed scale: the same colours everywhere. Tap for Auto.';
  }
  // The colour-scale switch, inside the opened card.
  chip.onclick=e=>{e.preventDefault();e.stopPropagation();auto=!auto;try{localStorage.setItem(SCALE_KEY,auto?'auto':'fixed');}catch{}showScale();attach();};
  // A tap, pan or zoom anywhere outside the opened card folds it away.
  const fold=e=>{if(legend.open&&!legend.contains(e.target))legend.open=false;};
  document.addEventListener('pointerdown',fold,true);document.addEventListener('wheel',fold,{capture:true,passive:true});
  showScale();
  function detach(){
    if(!stop)return;
    clearFreezing();
    if(flat)map._removeStyleLayer(ID);else scene.removeLayer(ID);
    scene.removeSource(ID);stop();stop=null;clearTimeout(refresh);
  }
  // "+3h" counts from when the layer was drawn: a moving "now" would make every check see a new time and redraw it.
  let base=Date.now();
  const time=()=>schedule?.steps[index]?.time??(index?new Date(base+offsets[index]*HOUR).toISOString():undefined);
  function attach(){
    detach();if(!enabled||(flat&&!map._loaded))return;base=Date.now();
    display('Loading…','');
    const protocol='rctemp'+(++generation);
    stop=temperatureTiles(L.gl,protocol,scene,time(),display,auto);
    scene.addSource(ID,{type:'raster',tiles:[protocol+'://{z}/{x}/{y}'],tileSize:512,maxzoom:MAX_Z});
    // Auto colours carry their own strength (about 20 % at the ends, 2 % mid-range); the Fixed ramp is one even wash.
    const layer={id:ID,type:'raster',source:ID,paint:auto?{'raster-opacity':1,'raster-fade-duration':0}:{'raster-opacity':.16,'raster-layer-blend':'multiply','raster-fade-duration':0}};
    if(flat)map._addStyleLayer(layer,225);else scene.addLayer(layer);
    order();
    const now=Date.now();refresh=setTimeout(attach,Math.min(30*60000,HOUR-now%HOUR+100));
  }
  function sync(){
    if(!enabled)return;
    const next=getSchedule(),key=JSON.stringify([next?.zone,next?.steps]);
    if(key===signature)return;
    const old=schedule?.steps[index],oldTime=time();
    index=old&&next?.steps[0]?.time===schedule.steps[0].time?Math.max(0,next.steps.findIndex(s=>s.label===old.label&&s.distance===old.distance)):0;
    schedule=next;signature=key;
    const labels=schedule?.steps.length?schedule.steps.map(s=>s.label):['Now','+3h','+6h','+12h'];
    slider.max=labels.length-1;slider.value=index;slider.disabled=labels.length<2;
    const ticks=schedule?.steps.length&&labels.length>2?[labels[0],labels.at(-1)]:labels;
    $('temp-ticks').replaceChildren(...ticks.map(textContent=>Object.assign(document.createElement('span'),{textContent})));
    label();if(!stop||oldTime!==time())attach();
  }
  function label(){
    const step=schedule?.steps[index],instant=time(),name=step?.label??(index?'+'+offsets[index]+'h':'Now');
    const date=instant?new Date(instant).toLocaleString([],{timeZone:schedule?.zone||undefined,month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'}):'';
    const shown=[name,step?.approximate?'≈ '+date:date].filter(Boolean).join(' · ');
    $('temp-time').textContent=shown;slider.title=shown;slider.setAttribute('aria-valuetext',shown);
  }
  function switchOn(on){
    enabled=menu.checked=toggle.checked=on;legend.hidden=!on;index=0;signature=undefined;schedule=null;
    if(on)sync();else{legend.open=false;detach();}
  }
  menu.onchange=()=>switchOn(menu.checked);toggle.onchange=()=>{switchOn(toggle.checked);if(!enabled)$('layers-button').focus();};
  slider.oninput=()=>{index=Number(slider.value);base=Date.now();label();};slider.onchange=attach;
  // Keep the pill in the active map's stacking context so a point popup can cover it.
  scene.getContainer().append(legend);
  window.addEventListener('terrain-scene',e=>{detach();flat=!e.detail;scene=e.detail||map._ml;scene.getContainer().append(legend);attach();});
  window.addEventListener('basemaplayers',()=>{if(flat)order();});
  window.addEventListener('sheetstate',sync);map._whenLoaded(()=>{if(!stop)attach();});
  // Back online: tiles drawn from a saved forecast are drawn again from the live one.
  window.addEventListener('saved-forecast',e=>{if(!e.detail?.savedAt&&stop?.offline())attach();});
  return {sync,activeTime:()=>enabled?time():getSchedule()?.steps[0]?.time};
}
