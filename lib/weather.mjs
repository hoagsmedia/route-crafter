import SunCalc from 'suncalc';
const directions={N:0,NNE:22.5,NE:45,ENE:67.5,E:90,ESE:112.5,SE:135,SSE:157.5,S:180,SSW:202.5,SW:225,WSW:247.5,W:270,WNW:292.5,NW:315,NNW:337.5};
const celsius=p=>p.temperatureUnit==='F'?Math.round((p.temperature-32)*5/9*10)/10:p.temperature;
const wind=p=>{const values=String(p.windSpeed||'').match(/[\d.]+/g)?.map(Number)||[0];return Math.round(Math.max(...values)*(String(p.windSpeed).includes('mph')?1.609344:1));};
export function normalizeNWS(hourly,daily,alerts=[]){
  const periods=hourly.properties?.periods,days=daily.properties?.periods;if(!periods?.length||!days?.length)throw Error('No forecast periods available.');const first=periods[0],groups=new Map();
  for(const p of days){const day=p.startTime.slice(0,10),g=groups.get(day)||{temperatures:[],rain:[]};g.temperatures.push(celsius(p));if(Number.isFinite(p.probabilityOfPrecipitation?.value))g.rain.push(p.probabilityOfPrecipitation.value);groups.set(day,g);}
  const entries=[...groups].slice(0,7);
  return {source:'NOAA / National Weather Service forecast',timezone_abbreviation:'local forecast time',current:{time:first.startTime,temperature_2m:celsius(first),apparent_temperature:null,relative_humidity_2m:Number.isFinite(first.relativeHumidity?.value)?first.relativeHumidity.value:null,wind_speed_10m:wind(first),wind_direction_10m:directions[first.windDirection]??null,wind_gusts_10m:null},hourly:{time:periods.map(p=>p.startTime),temperature_2m:periods.map(celsius),precipitation_probability:periods.map(p=>p.probabilityOfPrecipitation?.value??null),wind_speed_10m:periods.map(wind),wind_direction_10m:periods.map(p=>directions[p.windDirection]??null),wind_gusts_10m:periods.map(()=>null)},daily:{time:entries.map(([day])=>day),temperature_2m_min:entries.map(([,g])=>Math.min(...g.temperatures)),temperature_2m_max:entries.map(([,g])=>Math.max(...g.temperatures)),precipitation_probability_max:entries.map(([,g])=>g.rain.length?Math.max(...g.rain):null),sunrise:entries.map(()=>null),sunset:entries.map(()=>null)},alerts:alerts.map(a=>({headline:a.properties?.headline,description:a.properties?.description,severity:a.properties?.severity,expires:a.properties?.expires})),issuedAt:hourly.properties.generatedAt};
}
export const nwsPoint=(lat,lng,external)=>external(new URL(`https://api.weather.gov/points/${lat.toFixed(3)},${lng.toFixed(3)}`),86400000);
export const inNwsRegion=(lat,lng)=>(lat>=17&&lat<=73&&lng>=-180&&lng<=-64)||(lat>=50&&lat<=55&&lng>=170)||(lat>=13&&lat<=21&&lng>=144&&lng<=146)||(lat>=-15&&lat<=-10&&lng>=-172&&lng<=-168);
export async function nwsWeather(lat,lng,external){
  const point=await nwsPoint(lat,lng,external);
  const hourURL=new URL(point.properties?.forecastHourly),dayURL=new URL(point.properties?.forecast);
  if(hourURL.hostname!=='api.weather.gov'||dayURL.hostname!=='api.weather.gov')throw Error('Unexpected forecast source.');
  const [hourly,daily,alerts]=await Promise.all([external(hourURL),external(dayURL),external(new URL(`https://api.weather.gov/alerts/active?point=${lat.toFixed(3)},${lng.toFixed(3)}`),300000).catch(()=>({features:[]}))]);const result=normalizeNWS(hourly,daily,alerts.features),timezone=point.properties.timeZone||'UTC';
  const local=date=>{if(!Number.isFinite(date.getTime()))return null;const parts=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(date),p=Object.fromEntries(parts.map(v=>[v.type,v.value]));return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;};
  result.daily.time.forEach((day,i)=>{const times=SunCalc.getTimes(new Date(day+'T12:00:00Z'),lat,lng);result.daily.sunrise[i]=local(times.sunrise);result.daily.sunset[i]=local(times.sunset);});result.timezone_abbreviation=timezone;result.sunTimesSource='SunCalc astronomical estimates; excludes terrain horizon';return result;
}
