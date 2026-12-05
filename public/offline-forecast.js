// The forecasts saved with offline maps, used when the server cannot be reached: the point forecast card, the
// temperature layer and waypoint times. Saying so is the connection banner's job alone (reachability.js): every use
// here reports the saved forecast it read, and the banner names the oldest one in use.
import {listPacks} from './packs.js';
import {snapshotForecast} from './forecast-snapshot.js';
import {elevationAt} from './dem.js';

let loaded=null;const inUse=new Map();
window.addEventListener('packschange',()=>{loaded=null;});
const snapshots=()=>loaded??=listPacks().then(packs=>packs.filter(p=>!p.removed&&Array.isArray(p.forecast?.cells)).map(p=>({...p.forecast,id:p.id})),()=>{loaded=null;return [];});
function announce(){
  const oldest=[...inUse.values()].sort()[0]??null;
  window.dispatchEvent(new CustomEvent('saved-forecast',{detail:{savedAt:oldest}}));
}
function use(result){
  if(!result?.saved||inUse.has(result.saved.id))return result;
  inUse.set(result.saved.id,result.saved.fetchedAt);announce();return result;
}
// Live again: nothing shown from now on comes from a saved forecast.
window.addEventListener('server-recovered',()=>{if(inUse.size){inUse.clear();announce();}});

/** The connection banner already knows the server cannot be reached: go straight to what is saved (no request timeout first). */
export const serverDown=()=>navigator.onLine===false||document.documentElement?.dataset.server==='down';
/** True for a failure to reach the server (no network, a timeout, the proxy's error page), not a reply from it. */
export const unreachable=e=>e instanceof TypeError||e?.name==='TimeoutError'||(e?.status>=500&&!e.body);

/** The saved forecast at a place, shaped like GET /api/elevation-weather, or null (no forecast offline). */
export async function savedForecast({lat,lng,elevationMeters,time,periods=4}){
  return use(snapshotForecast(await snapshots(),{lat,lng,elevationMeters,time,periods}));
}
/** Temperature-layer references (as POST /api/elevation-weather/grid), already at sea level; null where none is saved. */
export async function savedReferences(cells,time){
  const list=await snapshots();
  return cells.map(({lat,lng})=>{
    const w=use(snapshotForecast(list,{lat,lng,elevationMeters:0,time,periods:1})),p=w?.periods[0];
    return p?{referenceTemperatureF:p.temperatureF,referenceElevationMeters:0,lapseRateFPerMeter:w.lapseRateFPerMeter,source:p.source,timezone:p.timezone,time:p.time,saved:true}:null;
  });
}
/** Waypoint temperatures (as POST /api/elevation-weather): {missing:true} where no forecast is saved for that place and time. */
export async function savedWaypoints(points){
  const out=[];
  for(const {lat,lng,time} of points){
    let z;try{z=await elevationAt(lat,lng);}catch{out.push({missing:true});continue;}
    const p=(await savedForecast({lat,lng,elevationMeters:z,time,periods:1}))?.periods[0];
    out.push(p?{temperatureF:p.temperatureF,source:p.source,elevationMeters:z,saved:true}:{missing:true});
  }
  return out;
}
