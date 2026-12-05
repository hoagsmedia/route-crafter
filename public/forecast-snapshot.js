// The forecast saved with an offline map pack, and the elevation maths the server applies online
// (lib/elevation-weather.mjs). No DOM: shared by the server, the browser and the Node tests.
export const HOUR=3600000,LAPSE=0.0118,CELL_DEG=0.05,MAX_SPAN_DEG=5,MARGIN_DEG=0.1;
export const FIELDS=['temperatureF','apparentF','windMph','windDirection','precipitationProbability','skyCover'];
const rounded=v=>Number.isFinite(v)?Math.round(v*10)/10:null;

// A reference value at one height, `delta` °F warmer than the place asked about (lapse rate × height difference).
export function downscale(p,delta,time){
  const t=p.temperatureF-delta,w=p.windMph;
  const feels=Number.isFinite(p.apparentF)?p.apparentF-delta:t<=50&&w>3?35.74+0.6215*t-35.75*w**0.16+0.4275*t*w**0.16:null;
  return {time:new Date(time).toISOString(),referenceTemperatureF:rounded(p.temperatureF),temperatureF:rounded(t),apparentF:rounded(feels),
    windMph:rounded(w),windDirection:rounded(p.windDirection),precipitationProbability:rounded(p.precipitationProbability),skyCover:rounded(p.skyCover)};
}

// A pack's bounding box {s,n,w,e}: on the map and at most 5° each way.
export const validBounds=b=>!!b&&typeof b==='object'&&['s','n','w','e'].every(k=>typeof b[k]==='number'&&Number.isFinite(b[k]))&&
  b.s>=-90&&b.n<=90&&b.w>=-180&&b.e<=180&&b.s<b.n&&b.w<b.e&&b.n-b.s<=MAX_SPAN_DEG&&b.e-b.w<=MAX_SPAN_DEG;

// Up to 8 × 8 reference cells spread over the box, on the server's 0.05° forecast grid (a small area is one cell).
export function packCells(b){
  const axis=(lo,hi)=>{const n=Math.min(8,Math.max(1,Math.ceil((hi-lo)/CELL_DEG)));return Array.from({length:n},(_,i)=>lo+(hi-lo)*(i+.5)/n);};
  const snap=v=>Number((Math.round(v/CELL_DEG)*CELL_DEG).toFixed(2)),seen=new Map();
  for(const lat of axis(b.s,b.n))for(const lng of axis(b.w,b.e)){const c={lat:Math.max(-90,Math.min(90,snap(lat))),lng:Math.max(-180,Math.min(180,snap(lng)))};seen.set(c.lat+','+c.lng,c);}
  return [...seen.values()];
}

// The saved hour holding `at` (never an earlier one), or -1.
export function hourIndex(cell,at){
  const i=Math.floor((at-Date.parse(cell.start))/HOUR);
  return i>=0&&Number.isFinite(cell.hours?.temperatureF?.[i])?i:-1;
}
const covers=(s,lat,lng)=>{const b=s.bounds;return !!b&&lat>=b.s-MARGIN_DEG&&lat<=b.n+MARGIN_DEG&&lng>=b.w-MARGIN_DEG&&lng<=b.e+MARGIN_DEG;};
const km=(a,lat,lng)=>Math.hypot(a.lat-lat,(a.lng-lng)*Math.cos(lat*Math.PI/180))*111.32;

// One reference reading at sea level for `at`: temperatures blended between the four nearest cells (inverse distance
// squared, each brought to sea level first), the rest from the nearest cell.
function seaLevel(snapshot,lat,lng,at){
  const near=snapshot.cells.map(c=>({c,i:hourIndex(c,at),d:km(c,lat,lng)})).filter(x=>x.i>=0).sort((a,b)=>a.d-b.d).slice(0,4);
  if(!near.length)return null;
  const lapse=snapshot.lapseRateFPerMeter??LAPSE,blend=k=>{let sum=0,weight=0;
    for(const {c,i,d} of near){const v=c.hours[k]?.[i];if(!Number.isFinite(v))continue;const w=1/Math.max(d,.01)**2;sum+=w*(v+lapse*c.referenceElevationMeters);weight+=w;}
    return weight?sum/weight:null;};
  const {c,i}=near[0],p=Object.fromEntries(FIELDS.map(k=>[k,c.hours[k]?.[i]??null]));
  return {...p,temperatureF:blend('temperatureF'),apparentF:blend('apparentF'),cell:c,start:Date.parse(c.start)+i*HOUR};
}

/** The saved forecast for a place, shaped like GET /api/elevation-weather; null when no saved forecast covers the place
 *  and time. `snapshots` are pack forecasts ({id, fetchedAt, bounds, cells}); the most recently saved one that holds the
 *  hour wins. A time more than an hour past is not offered (online, it would be a monthly average). */
export function snapshotForecast(snapshots,{lat,lng,elevationMeters,time,now=Date.now(),periods=4}){
  if(!Number.isFinite(lat)||!Number.isFinite(lng)||!Number.isFinite(elevationMeters))return null;
  const asked=time===undefined?now:Date.parse(time);if(!Number.isFinite(asked)||asked<now-HOUR)return null;
  const at=asked<now?now:asked;// a start set a few minutes ago is this hour's forecast, as online
  const options=(snapshots||[]).filter(s=>Array.isArray(s?.cells)&&covers(s,lat,lng)).sort((a,b)=>String(b.fetchedAt).localeCompare(String(a.fetchedAt)));
  for(const snapshot of options){
    const first=seaLevel(snapshot,lat,lng,at);if(!first||!Number.isFinite(first.temperatureF))continue;
    const lapse=snapshot.lapseRateFPerMeter??LAPSE,out=[];
    for(let k=0;k<periods;k++){
      const time=k?first.start+k*HOUR:at,p=k?seaLevel(snapshot,lat,lng,time):first;
      if(!p||!Number.isFinite(p.temperatureF))break;
      const {source,grid,timezone}=p.cell;
      out.push({...downscale(p,lapse*elevationMeters,time),source,grid,timezone,referenceElevationMeters:0,saved:true});
    }
    const {source,grid,timezone}=first.cell;
    return {source,grid,timezone,referenceElevationMeters:0,elevationMeters,lapseRateFPerMeter:lapse,periods:out,saved:{id:snapshot.id,fetchedAt:snapshot.fetchedAt}};
  }
  return null;
}

// A snapshot as the server sends it, checked before it is kept with a pack.
export const validSnapshot=s=>!!s&&s.v===1&&typeof s.fetchedAt==='string'&&validBounds(s.bounds)&&Array.isArray(s.cells)&&s.cells.length>0&&
  s.cells.every(c=>Number.isFinite(c?.lat)&&Number.isFinite(c?.lng)&&Number.isFinite(c?.referenceElevationMeters)&&Number.isFinite(Date.parse(c?.start))&&Array.isArray(c?.hours?.temperatureF));
