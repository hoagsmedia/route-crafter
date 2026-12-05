import {permitBookingUrl} from './recgov-links.mjs';
// POI coordinates, wilderness tests and demand aggregation stay on the host.
import tzLookup from '@photostructure/tz-lookup';
import {distance} from '../public/geo.js';
import {permitCheck} from './permits.mjs';

const DAY=86400000, RADIUS=15, TTL=10*60000;
const dateAt=(date,delta)=>new Date(Date.parse(date)+delta*DAY).toISOString().slice(0,10);
const plain=s=>String(s??'').replace(/<[^>]*>/g,' ').replace(/[<>]/g,'').replace(/\s+/g,' ').trim();
const idOK=s=>typeof s==='string'&&/^[\w-]{1,64}$/.test(s);
export const isSummit=({kind,name})=>/^(peak|volcano)$/i.test(kind)||!kind&&/\b(mount|mt|peak|summit|dome|spire|needle)\b/i.test(name)&&!/\b(lake|trailhead|camp|pass|saddle)\b/i.test(name);

export function poiQuery(q){
  const lat=q.get('lat'),lng=q.get('lng'),name=q.get('name')??'',kind=q.get('kind')??'';
  if(!lat?.trim()||!lng?.trim()||!(Math.abs(Number(lat))<=90&&Math.abs(Number(lng))<=180)||
    name.length>120||kind.length>64||/[<>\u0000-\u001f]/.test(name+kind))throw Error('Invalid point of interest.');
  return {lat:Number(lat),lng:Number(lng),name:name.trim(),kind:kind.trim()};
}

function pointPermits(p,nearby,wilderness,recgov){
  const overnight=/^(camp_site|shelter|alpine_hut|wilderness_hut)$/.test(p.kind);
  const check=permitCheck({points:[p],overnight},{wilderness,recgov,nearby:{
    available:true,entrances:nearby.map(e=>({...e,bookingUrl:e.url}))}});
  const areas=[...new Set(check.items.flatMap(i=>i.reasons.filter(r=>r.kind==='wilderness').map(r=>plain(r.title))).filter(Boolean))];
  const rules=check.items.flatMap(i=>i.need==='needed'?[plain(i.permit)+' required']:
    i.need==='check'&&i.permit&&i.reasons.some(r=>r.kind==='wilderness')?[plain(i.permit)+' (verify requirement)']:[]);
  const summary=overnight?(areas.length?'Overnight: wilderness permit ('+areas.join(', ')+')':''):
    rules.length?'Day hike: '+rules.join(' · '):'';
  return {wilderness:areas,entrances:nearby.slice(0,5),summary};
}

const locationName=s=>plain(s).toLowerCase();
const counts=()=>({months:Array(12).fill(0),weekdays:Array(7).fill(0),annual:0,personDays:0,
  onTrailEstimate:0,startingToday:0,next7Days:0});

export function facilityDemand(result,today){
  const groups=new Map(),start=dateAt(today,-364),end=dateAt(today,7);
  for(const row of result.days){
    if(!/permit/i.test(row.inventory_type||row.use_type)||row.date<start||row.date>end)continue;
    const names=[...new Set([row.park,row.parent_location].map(locationName).filter(Boolean))];
    const key=JSON.stringify(names);
    if(!groups.has(key))groups.set(key,{...counts(),names});
    const group=groups.get(key),n=row.people;
    // The importer sums nights across reservations with the same date and location.
    const dayUse=/^day(?:[ -]?use)?$/i.test(row.use_type);
    const nights=dayUse?0:row.nights/Math.max(1,row.reservations||1);
    if(row.date<=today){
      const d=new Date(row.date);
      group.annual+=n;group.months[d.getUTCMonth()]+=n;group.weekdays[d.getUTCDay()]+=n;
      group.personDays+=n*(1+nights);
      if((Date.parse(today)-d.getTime())/DAY<=nights)group.onTrailEstimate+=n;
      if(row.date===today)group.startingToday+=n;
    }else group.next7Days+=n;
  }
  // Demand is pulled once a day for the day before: data up to two days old is current.
  const checkpoints=[result.latestWithData,result.lastPulled].filter(Boolean);
  return {groups:[...groups.values()],current:result.available!==false&&checkpoints.length>0&&checkpoints.every(d=>d>=dateAt(today,-2)),
    asOf:result.lastPulled||result.latestWithData};
}

function scopedDemand(score,entries){
  const names=new Set(entries.map(e=>locationName(e.name)));
  const local=score.groups.filter(g=>g.names.some(n=>names.has(n)));
  return {...score,groups:local.length?local:score.groups,facilityWide:!local.length};
}

export function demandSummary(facilities){
  const groups=facilities.flatMap(f=>f.groups),sum=key=>groups.reduce((n,g)=>n+g[key],0);
  const weekdays=Array.from({length:7},(_,i)=>groups.reduce((n,g)=>n+g.weekdays[i],0));
  const max=Math.max(...weekdays),weekday=weekdays.indexOf(max);
  const facilityWide=facilities.some(f=>f.facilityWide);
  const popularTimes=max>0?{facilityWide,months:Array.from({length:12},(_,i)=>groups.reduce((n,g)=>n+g.months[i],0)),
    busiestWeekday:weekday===weekdays.lastIndexOf(max)?['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][weekday]:null}:null;
  const estimate=sum('onTrailEstimate'),typical=sum('personDays')/365;
  const busy=facilities.length&&facilities.every(f=>f.current)?{facilityWide,onTrailEstimate:estimate,
    startingToday:sum('startingToday'),next7Days:sum('next7Days'),asOf:facilities.map(f=>f.asOf).sort()[0],
    level:estimate===0||estimate<typical*.5?'Quiet':estimate>typical*1.5?'Busy':'Moderate'}:null;
  return {busy,popularTimes};
}

function entrance(row){
  const rawId=String(row.facilityId??row.facility??''),facility=idOK(rawId)?rawId:'',fields=[...(row.attributes||[]),...(row.details||[])];
  return {id:plain(row.id),name:plain(row.name),lat:row.lat,lng:row.lng,facility,facilityName:plain(row.facilityName||row.permit),
    type:plain(row.type),code:plain(row.code),url:facility?permitBookingUrl(facility):'',
    conditions:fields.filter(f=>/quota|season/i.test(f.name)).map(f=>({name:plain(f.name),value:plain(f.value)}))};
}
const km=(a,b)=>distance([a,b])/1000;
function located(rows,p){
  return rows.map(row=>({...row,distanceKm:km(p,row)})).filter(row=>row.distanceKm<=RADIUS)
    .sort((a,b)=>a.distanceKm-b.distanceKm||a.name.localeCompare(b.name));
}

function trailheads(rows,p,popularity,complete){
  const seen=new Set();
  const ranked=located(rows,p).filter(row=>{
    const key=[locationName(row.name),row.lat.toFixed(4),row.lng.toFixed(4)].join('/');
    if(seen.has(key))return false;
    seen.add(key);return true;
  });
  for(const row of ranked){
    const score=popularity.get(locationName(row.name));
    if(score!=null)row.popularity=score;
  }
  const nearest=ranked[0];
  if(complete)ranked.sort((a,b)=>(b.popularity??-1)-(a.popularity??-1)||a.distanceKm-b.distanceKm);
  const top=ranked.slice(0,5);
  if(nearest&&!top.includes(nearest))top[top.length-1]=nearest;
  return top;
}

const demandCaches=new WeakMap();
export function createPoiInfo({permits,recgov,wilderness,clock=Date.now}){
  const cells=new Map();
  if(!demandCaches.has(permits))demandCaches.set(permits,{scores:new Map(),retryAfter:0});
  const cache=demandCaches.get(permits);
  function demand(facility,today,now){
    const key=facility+'/'+today,cached=cache.scores.get(key);
    if(cached?.until>now)return cached.score;
    if(now<cache.retryAfter)return null;
    const range=new URLSearchParams({facility,from:dateAt(today,-364),to:dateAt(today,7)});
    let score=null;
    try{
      const result=permits.demand(range,372);
      if(result.available!==false)score=facilityDemand(result,today);
    }catch(e){
      if(e.status!==503)throw e;
      cache.retryAfter=now+30000;return null;
    }
    cache.scores.delete(key);
    if(cache.scores.size>=256)cache.scores.delete(cache.scores.keys().next().value);
    cache.scores.set(key,{score,until:now+TTL});
    return score;
  }
  async function load(center){
    // A one-kilometre margin covers the whole rounded cell. Distances and rules use the exact tap.
    const nearby=await permits.nearby(new URLSearchParams({...center,radius:RADIUS+1}));
    const entries=new Map(nearby.entrances.map(e=>[String(e.id),entrance(e)])),starts=[];
    recgov.load();
    // The viewport API truncates at 400 arbitrary pins. Inspect its same local index for ranked searches.
    for(const r of recgov.points){
      if(Math.abs(r.lat-center.lat)>.15||km(center,r)>RADIUS+1)continue;
      if(r.kind==='permit-entrance'){
        const mirror=entrance(r),local=entries.get(r.id);
        if(local)local.conditions.push(...mirror.conditions.filter(c=>!local.conditions.some(a=>a.name===c.name&&a.value===c.value)));
        else entries.set(r.id,mirror);
      }else if(r.name&&/\btrail[ -]?heads?\b/i.test(r.name+' '+r.type)&&
        !/exit|day[ -]use|\(OLD\)|\b(?:permit|campground)\b/i.test(r.name+' '+r.type)){
        starts.push({name:plain(r.name),lat:r.lat,lng:r.lng});
      }
    }
    return {entries:[...entries.values()].filter(e=>e.name&&!/exit|day[ -]use/i.test(e.name+' '+e.type)&&
      !/\(OLD\)/i.test(e.name+' '+e.facilityName)),starts,truncated:nearby.truncated};
  }
  return async query=>{
    const p=poiQuery(query),now=clock(),center={lat:Number(p.lat.toFixed(2)),lng:Number(p.lng.toFixed(2))};
    const today=new Intl.DateTimeFormat('en-CA',{timeZone:tzLookup(p.lat,p.lng),year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
    const key=[center.lat,center.lng,today].join('/');
    let cell=cells.get(key);
    if(!cell||cell.until<=now){
      cells.delete(key);
      if(cells.size>=256)cells.delete(cells.keys().next().value);
      cell={until:now+TTL,data:load(center)};cells.set(key,cell);
      cell.data.catch(()=>{if(cells.get(key)===cell)cells.delete(key);});
    }
    const {entries,starts,truncated}=await cell.data;
    const nearby=located(entries,p),byFacility=Map.groupBy(nearby.filter(e=>e.facility),e=>e.facility);
    const facilities=[],popularity=new Map();
    for(const [id,entries] of [...byFacility].slice(0,8)){
      const score=demand(id,today,now);
      if(!score)continue;
      const scoped=scopedDemand(score,entries);
      facilities.push(scoped);
      const entryNames=new Set(entries.map(e=>locationName(e.name))),totals=new Map();
      for(const g of scoped.groups)for(const name of g.names){
        if(entryNames.has(name))totals.set(name,(totals.get(name)||0)+g.annual);
      }
      for(const [name,n] of totals)popularity.set(name,(popularity.get(name)||0)+n);
      for(const e of entries){
        const n=totals.get(locationName(e.name));
        if(n!=null)e.popularity=n;
      }
    }
    const complete=!truncated&&nearby.every(e=>e.facility)&&facilities.length===byFacility.size;
    return {permits:pointPermits(p,nearby,wilderness,recgov),trailheads:trailheads(starts,p,popularity,complete),
      ...demandSummary(complete?facilities:[]),summit:isSummit(p)};
  };
}
