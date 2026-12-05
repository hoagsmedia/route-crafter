// Ten complete calendar years. Store only the 24 hourly means, permanently, in the map cache.
const variables=['temperature_2m','apparent_temperature','wind_speed_10m','wind_direction_10m','precipitation','cloud_cover'];
const date=ms=>new Date(ms).toISOString().slice(0,10);
const average=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
function meanDirection(degrees){
  const radians=degrees.map(v=>v*Math.PI/180),x=average(radians.map(Math.cos)),y=average(radians.map(Math.sin));
  return degrees.length&&Math.hypot(x,y)>1e-6?(Math.atan2(y,x)*180/Math.PI+360)%360:null;
}
export function localClock(timeZone){
  const clock=new Intl.DateTimeFormat('en-US',{timeZone,month:'numeric',hour:'numeric',hourCycle:'h23'});
  return ms=>{const parts=Object.fromEntries(clock.formatToParts(ms).map(v=>[v.type,v.value]));return {month:+parts.month,hour:+parts.hour};};
}
export function monthlyNormals(db,external){
  db.exec('CREATE TABLE IF NOT EXISTS weather_normals(cell TEXT, month INTEGER, body TEXT NOT NULL, PRIMARY KEY(cell,month))');
  const lookup=db.prepare('SELECT body FROM weather_normals WHERE cell=? AND month=?'),
    zone=db.prepare("SELECT json_extract(body,'$.timezone') AS tz FROM weather_normals WHERE cell=? LIMIT 1"),
    save=db.prepare('INSERT OR IGNORE INTO weather_normals VALUES(?,?,?)'),pending=new Map();
  return async function normals(latitude,longitude,at,now){
    // ERA5 trails real time by several days, including just after New Year.
    const cell=`era5-v1/${latitude},${longitude}`,year=new Date(now-7*86400000).getUTCFullYear()-1;
    function readYear(y,month){
      const url=new URL('https://archive-api.open-meteo.com/v1/archive');
      // Pad both ends: the API's date boundaries use a fixed offset; bin each instant in civil time below.
      url.search=new URLSearchParams({latitude,longitude,start_date:date(Date.UTC(y,month-1,0)),end_date:date(Date.UTC(y,month,1)),
        hourly:variables.join(','),temperature_unit:'fahrenheit',wind_speed_unit:'mph',timezone:'auto',timeformat:'unixtime',models:'era5'});
      return external(url,86400000);
    }
    const timezone=zone.get(cell)?.tz||(await readYear(year,new Date(at).getUTCMonth()+1)).timezone;
    if(!timezone)throw Error('Archive time zone unavailable.');
    const local=localClock(timezone),{month}=local(at),key=cell+'/'+month,hit=lookup.get(cell,month);
    if(hit)return JSON.parse(hit.body);
    if(pending.has(key))return pending.get(key);
    if(pending.size>=3)throw Object.assign(Error('Historical weather is busy. Try again shortly.'),{status:503});
    const job=(async()=>{
      const bins=Array.from({length:24},()=>variables.map(()=>[]));let referenceElevationMeters;
      for(let y=year;y>year-10;y--){
        const data=await readYear(y,month),h=data.hourly;
        if(!Number.isFinite(data.elevation)||!h?.time?.length||variables.some(k=>h[k]?.length!==h.time.length)||data.timezone!==timezone||
          (referenceElevationMeters!==undefined&&referenceElevationMeters!==data.elevation))throw Error('Incomplete archive weather.');
        referenceElevationMeters=data.elevation;
        let samples=0;
        h.time.forEach((sec,i)=>{const t=local(sec*1000);if(t.month!==month)return;
          if(Number.isFinite(h.temperature_2m[i]))samples++;
          variables.forEach((name,j)=>{const v=h[name]?.[i];if(Number.isFinite(v))bins[t.hour][j].push(name==='precipitation'?Number(v>0)*100:v);});});
        const days=new Date(Date.UTC(y,month,0)).getUTCDate();
        if(samples<days*24-2)throw Error('Incomplete archive month.');
      }
      const hours=bins.map(([temp,feels,wind,dir,rain,sky])=>({temperatureF:average(temp),apparentF:average(feels),windMph:average(wind),
        windDirection:meanDirection(dir),precipitationProbability:average(rain),skyCover:average(sky)}));
      const result={source:'historical_monthly_avg',grid:cell,timezone,month,firstYear:year-9,lastYear:year,referenceElevationMeters,hours};
      save.run(cell,month,JSON.stringify(result));return result;
    })().finally(()=>pending.delete(key));
    pending.set(key,job);return job;
  };
}
