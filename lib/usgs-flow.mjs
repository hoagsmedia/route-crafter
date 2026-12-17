// USGS NWIS instantaneous discharge (parameter 00060, cubic feet per second).
const MAX_AGE=6*3600000;
export function parseFlow(payload,now=Date.now()){
  if(!Array.isArray(payload?.value?.timeSeries))throw Error('Missing USGS flow data');
  const gauges=new Map();
  for(const series of payload.value.timeSeries){
    const info=series.sourceInfo,code=info?.siteCode?.[0]?.value;
    const location=info?.geoLocation?.geogLocation,lat=location?.latitude,lng=location?.longitude;
    const reading=series.values?.[0]?.value?.at(-1);
    if(!code||!Number.isFinite(lat)||!Number.isFinite(lng)||!String(reading?.value??'').trim())continue;
    const flow=Number(reading.value),time=Date.parse(reading.dateTime);
    if(!Number.isFinite(flow)||flow<0||!Number.isFinite(time)||now-time>MAX_AGE||flow===Number(series.variable?.noDataValue??NaN))continue;
    const id='flow-'+code,at=new Date(time).toISOString();
    if(gauges.has(id)&&gauges.get(id).at>=at)continue;
    const name=info.siteName?.trim().toLowerCase().replace(/\b[a-z]/g,c=>c.toUpperCase())||'Stream gauge';
    gauges.set(id,{id,kind:'gauge',name,lat,lng,flow,at,sure:false,sources:['flow']});
  }
  return [...gauges.values()];
}

export class UsgsFlow{
  constructor({fetch=globalThis.fetch,now=Date.now,timeout=4000,capacity=128}={}){
    this.fetch=fetch;this.now=now;this.timeout=timeout;this.capacity=capacity;this.cache=new Map();
  }
  tile(x,y){
    const bounds=[x,y,x+1,y+1].map(n=>(n/4).toFixed(2)).join(',');
    const old=this.cache.get(bounds);
    if(old&&old.until>this.now())return old;
    // Refreshing: the last good readings stay while the new ones load, and after a failure (until they are too old).
    const entry={until:Infinity,points:old?.points,stale:!!old?.points};
    this.cache.delete(bounds);
    this.cache.set(bounds,entry);
    if(this.cache.size>this.capacity)this.cache.delete(this.cache.keys().next().value);
    const url=new URL('https://waterservices.usgs.gov/nwis/iv/');
    url.search=new URLSearchParams({format:'json',bBox:bounds,parameterCd:'00060',siteStatus:'active',siteType:'ST'});
    entry.request=this.read(url).then(points=>{
      entry.points=points;entry.stale=false;entry.until=this.now()+15*60000;
    },()=>{
      entry.failed=!entry.points;entry.until=this.now()+60000;
    });
    return entry;
  }
  async within({west,south,east,north},{waitFor}={}){
    const entries=[];
    for(let x=Math.floor(west*4);x<Math.ceil(east*4)&&entries.length<16;x++){
      for(let y=Math.floor(south*4);y<Math.ceil(north*4)&&entries.length<16;y++)entries.push(this.tile(x,y));
    }
    // Mixed queries take a snapshot when the other providers are ready.
    await (waitFor??Promise.all(entries.map(e=>e.request)));
    const gauges=new Map(),now=this.now();
    for(const e of entries)for(const g of e.points||[]){
      if(g.lat>=south&&g.lat<=north&&g.lng>=west&&g.lng<=east&&now-Date.parse(g.at)<=MAX_AGE
        &&(!gauges.has(g.id)||gauges.get(g.id).at<g.at))gauges.set(g.id,g);
    }
    const pending=entries.some(e=>(!e.points||e.stale)&&!e.failed&&e.until===Infinity);
    const count=(Math.ceil(east*4)-Math.floor(west*4))*(Math.ceil(north*4)-Math.floor(south*4));
    return {sources:[...gauges.values()],pending,partial:pending||entries.length<count||entries.some(e=>e.failed)};
  }
  async read(url){
    const response=await this.fetch(url,{signal:AbortSignal.timeout(this.timeout)});
    if(!response.ok)throw Error('USGS flow unavailable');
    return parseFlow(await response.json(),this.now());
  }
}
