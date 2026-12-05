import {validCoordinate,isoInstant} from './geo.mjs';
import {inNwsRegion,nwsPoint} from './weather.mjs';
import {monthlyNormals,localClock} from './weather-normals.mjs';
import {downscale,LAPSE,FIELDS,validBounds,packCells} from '../public/forecast-snapshot.js';

const HOUR=3600000,WEEK=168*HOUR;
const live=(at,now)=>at>=now&&at<now+WEEK;
const rounded=v=>Number.isFinite(v)?Math.round(v*10)/10:null;
const gridFields=['elevation','temperature','apparentTemperature','windSpeed','windDirection','skyCover','probabilityOfPrecipitation'];
const slimGrid=({properties:p={}}={})=>({properties:{...Object.fromEntries(gridFields.map(k=>[k,p[k]])),updateTime:p.updateTime}});

// NWS grid values last for the whole ISO interval, sometimes spanning many consecutive hours.
function gridValue(field,at){
  for(const v of field?.values||[]){
    const [start,duration]=v.validTime.split('/'),ms=Date.parse(start),d=/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(duration);
    if(ms>at)break;
    if(d&&at<ms+((+d[1]||0)*24+(+d[2]||0)+(+d[3]||0)/60+(+d[4]||0)/3600)*HOUR)return Number.isFinite(v.value)?v.value:null;
  }
  return null;
}
async function nwsSeries(lat,lng,external){
  const {properties:p}=await nwsPoint(lat,lng,external),url=new URL(p.forecastGridData);
  if(url.origin!=='https://api.weather.gov'||!/^\/gridpoints\/[A-Z0-9]+\/-?\d+,-?\d+$/.test(url.pathname))throw Error('Unexpected forecast grid.');
  const {properties:g}=await external(new URL(url.pathname,url.origin),45*60000,slimGrid);
  if(!Number.isFinite(g.elevation?.value)||!g.elevation.unitCode.endsWith(':m'))throw Error('Forecast elevation unavailable.');
  return {source:'nws_forecast',grid:url.pathname.slice(12),timezone:p.timeZone,referenceElevationMeters:g.elevation.value,issuedAt:typeof g.updateTime==='string'?g.updateTime:null,
    period(at){
      const val=k=>gridValue(g[k],at),fahrenheit=k=>{const v=val(k);return v===null?null:g[k].uom?.endsWith(':degC')?32+v*1.8:g[k].uom?.endsWith(':degF')?v:null;};
      const speed=val('windSpeed'),factor={'wmoUnit:km_h-1':1/1.609344,'wmoUnit:m_s-1':2.23694,'wmoUnit:mi_h-1':1,'wmoUnit:kt':1.15078}[g.windSpeed?.uom];
      return {temperatureF:fahrenheit('temperature'),apparentF:fahrenheit('apparentTemperature'),windMph:speed!==null&&factor?speed*factor:null,
        windDirection:val('windDirection'),skyCover:val('skyCover'),precipitationProbability:val('probabilityOfPrecipitation')};
    }};
}
async function meteoSeries(latitude,longitude,external){
  const url=new URL('https://api.open-meteo.com/v1/forecast');
  url.search=new URLSearchParams({latitude,longitude,forecast_days:'9',timeformat:'unixtime',timezone:'auto',temperature_unit:'fahrenheit',wind_speed_unit:'mph',
    hourly:'temperature_2m,apparent_temperature,wind_speed_10m,wind_direction_10m,precipitation_probability,cloud_cover'});
  const {hourly:h,elevation,timezone}=await external(url,45*60000);
  if(!Number.isFinite(elevation)||!h?.time?.length)throw Error('Incomplete global forecast.');
  return {source:'open_meteo_forecast',grid:`meteo/${latitude},${longitude}`,timezone,referenceElevationMeters:elevation,
    period(at){const i=h.time.findIndex(s=>s*1000<=at&&at<s*1000+HOUR);
      return {temperatureF:h.temperature_2m?.[i],apparentF:h.apparent_temperature?.[i],windMph:h.wind_speed_10m?.[i],
        windDirection:h.wind_direction_10m?.[i],precipitationProbability:h.precipitation_probability?.[i],skyCover:h.cloud_cover?.[i]};}};
}
export function createElevationWeather({db,external,sample,clock=Date.now}){
  const normals=monthlyNormals(db,external);
  // The request and its cache key use the same cell centre. Spot elevation never leaves this server.
  const coord=n=>(Math.round(n*20)/20).toFixed(2);
  async function liveSeries(lat,lng,time){
    if(inNwsRegion(lat,lng))try{const s=await nwsSeries(lat,lng,external);if(Number.isFinite(s.period(time).temperatureF))return s;}catch{}
    return meteoSeries(coord(lat),coord(lng),external);
  }
  async function getElevationWeather(lat,lng,elevationMeters,targetIsoTimestamp,periodCount=4){
    if(!validCoordinate({lat,lng}))throw Error('Invalid forecast location.');
    if(elevationMeters!==undefined&&(!Number.isFinite(elevationMeters)||Math.abs(elevationMeters)>12000))throw Error('Invalid elevation.');
    const now=clock(),asked=targetIsoTimestamp===undefined?now:isoInstant(targetIsoTimestamp);
    if(!Number.isFinite(asked))throw Error('Use an ISO timestamp with a UTC offset.');
    // A start set a few minutes ago is still this hour's forecast, not a ten-year average.
    const at=asked<now&&asked>=now-HOUR?now:asked;
    async function series(time){
      if(live(time,now))return liveSeries(lat,lng,time);
      const {hours,...s}=await normals(coord(lat),coord(lng),time,now),local=localClock(s.timezone);
      return {...s,period(ms){const {month,hour}=local(ms);return month===s.month?hours[hour]:null;}};
    }
    const [first,z]=await Promise.all([series(at),elevationMeters??sample({lat,lng}).then(p=>p.value)]);
    if(!Number.isFinite(z))throw Error('Terrain elevation unavailable.');
    const minute=Number(new Intl.DateTimeFormat('en-US',{timeZone:first.timezone,minute:'numeric'}).format(at));
    const hour=Math.floor(at/60000)*60000-minute*60000,periods=[];
    let s=first;
    for(let i=0;i<periodCount;i++){
      const time=i?hour+i*HOUR:at;
      try{
        // The strip can cross a local month, a provider's last grid interval or either forecast boundary.
        const sameMode=live(time,now)===(s.source!=='historical_monthly_avg');
        let p=sameMode?s.period(time):null;
        if(i&&!Number.isFinite(p?.temperatureF)){s=await series(time);p=s.period(time);}
        if(!Number.isFinite(p?.temperatureF))throw Object.assign(Error('No weather available for this time.'),{status:503});
        periods.push({...downscale(p,LAPSE*(z-s.referenceElevationMeters),time),source:s.source,grid:s.grid,timezone:s.timezone,referenceElevationMeters:s.referenceElevationMeters});
      }catch(e){if(!periods.length)throw e;break;}
    }
    const {period,issuedAt,...metadata}=first;
    return {...metadata,elevationMeters:z,lapseRateFPerMeter:LAPSE,periods};
  }
  // Every live hour of one reference cell, from the current hour to the end of the forecast (offline packs).
  getElevationWeather.hourly=async(lat,lng)=>{
    if(!validCoordinate({lat,lng}))throw Error('Invalid forecast location.');
    const now=clock(),start=Math.floor(now/HOUR)*HOUR,s=await liveSeries(lat,lng,now),hours=Object.fromEntries(FIELDS.map(k=>[k,[]]));
    for(let t=start;t<now+WEEK;t+=HOUR){
      const p=s.period(t);if(!Number.isFinite(p?.temperatureF))break;
      for(const k of FIELDS)hours[k].push(rounded(p[k]));
    }
    if(!hours.temperatureF.length)throw Error('No forecast for this cell.');
    return {lat,lng,source:s.source,grid:s.grid,timezone:s.timezone,referenceElevationMeters:s.referenceElevationMeters,
      issuedAt:s.issuedAt??null,fetchedAt:new Date(now).toISOString(),start:new Date(start).toISOString(),hours};
  };
  return getElevationWeather;
}

// Only reference values leave this endpoint. A map tile supplies its own elevations.
export async function weatherGrid(getWeather,input,cancelled=()=>false){
  const {cells,time}=input||{};// a JSON null body is an invalid grid, not a crash
  if(!Array.isArray(cells)||!cells.length||cells.length>16||!cells.every(validCoordinate))throw Error('Invalid weather grid.');
  if(time!==undefined&&!Number.isFinite(isoInstant(time)))throw Error('Invalid forecast time.');
  const refs=await weatherBatch(cells,cancelled,async({lat,lng})=>{
    const {periods,lapseRateFPerMeter}=await getWeather(lat,lng,0,time,1);
    const {referenceTemperatureF,referenceElevationMeters,source,timezone,time:at}=periods[0];
    return {referenceTemperatureF,referenceElevationMeters,lapseRateFPerMeter,source,timezone,time:at};
  });
  return {refs};
}

export async function waypointWeather(getWeather,input,cancelled=()=>false){
  const {points}=input||{};
  if(!Array.isArray(points)||!points.length||points.length>16||!points.every(p=>validCoordinate(p)&&
    (p.time===undefined||Number.isFinite(isoInstant(p.time)))))throw Error('Invalid waypoint forecast batch.');
  const forecasts=await weatherBatch(points,cancelled,async({lat,lng,time})=>{
    const {periods,elevationMeters}=await getWeather(lat,lng,undefined,time,1);
    const {temperatureF,source}=periods[0];
    return {temperatureF,source,elevationMeters};
  });
  return {forecasts};
}
// The forecast saved with an offline map pack: up to 64 reference cells over its box, each with its reference
// elevation and every hour to the end of the forecast. Downscaled on the device like the map layer. Partial
// coverage is kept; no cell at all is an error, and the pack is saved without a forecast.
export async function packForecast(getWeather,input,cancelled=()=>false){
  const bounds=input?.bounds;
  if(!validBounds(bounds))throw Error('Invalid forecast area: give bounds {s,n,w,e} of at most 5° each way.');
  const cells=(await weatherBatch(packCells(bounds),cancelled,({lat,lng})=>getWeather.hourly(lat,lng))).filter(Boolean);
  if(!cells.length)throw Object.assign(Error('No forecast is available for this area.'),{status:503});
  const issued=cells.map(c=>c.issuedAt).filter(Boolean).sort();
  return {v:1,fetchedAt:cells[0].fetchedAt,issuedAt:issued[0]??null,bounds:{s:bounds.s,n:bounds.n,w:bounds.w,e:bounds.e},lapseRateFPerMeter:LAPSE,
    cells:cells.map(({fetchedAt,...c})=>c)};
}
async function weatherBatch(points,cancelled,read){
  const results=new Array(points.length).fill(null);
  let next=0;
  async function worker(){
    while(next<points.length&&!cancelled()){
      const i=next++;
      try{results[i]=await read(points[i]);}catch{/* Keep the other points when one provider fails. */}
    }
  }
  await Promise.all([worker(),worker()]);
  return results;
}
