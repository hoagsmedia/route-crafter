import {routeIndex,matchRoute,geometryKey} from './nav.js';
import {distance,climb} from './geo.js';
import {profileEffort} from './pace.js';

const clocks=new Map();
export function scheduleZoneLabel(zone,deviceZone){
  if(!zone)return '';
  try{
    if(zone===(deviceZone??Intl.DateTimeFormat().resolvedOptions().timeZone))return '';
    return new Intl.DateTimeFormat(undefined,{timeZone:zone,timeZoneName:'longGeneric'})
      .formatToParts().find(part=>part.type==='timeZoneName')?.value||'';
  }catch(error){
    if(error instanceof RangeError)return '';
    throw error;
  }
}
export function localMinute(instant,zone){
  let clock=clocks.get(zone);
  if(!clock){clock=new Intl.DateTimeFormat('en-US',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});clocks.set(zone,clock);}
  const p=Object.fromEntries(clock.formatToParts(new Date(instant)).map(v=>[v.type,v.value]));
  return p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':'+p.minute;
}
// Try the offsets on either side of this civil date. A gap has no match and a fold has two.
export function localInstants(value,zone){
  const wall=Date.parse(value+'Z');
  if(!Number.isFinite(wall))return [];
  const candidates=new Set();
  for(const day of [-1,0,1]){
    const probe=wall+day*86400000,offset=Date.parse(localMinute(probe,zone)+'Z')-probe;
    const at=wall-offset;
    if(localMinute(at,zone)===value)candidates.add(new Date(at).toISOString());
  }
  return [...candidates].sort();
}

// Reuse waypoint projections when only the times or names change. Identical ground on a return
// leg maps to its first visit, even when the saved geometry is rebuilt during an out & back edit.
const paths=new WeakMap();
function schedulePath(route,points){
  const key=geometryKey(points);
  let path=paths.get(route);
  if(path?.index.key===key)return path;
  const index=routeIndex(points),locations=new Map();
  points.forEach((p,i)=>{const k=p.lat+','+p.lng;if(!locations.has(k))locations.set(k,index.cum[i]);});
  path={index,along(p){
    const k=p.lat+','+p.lng;
    if(!locations.has(k))locations.set(k,matchRoute(index,p)?.along??0);
    return locations.get(k);
  }};
  paths.set(route,path);
  return path;
}

function recordedProfile(points){
  const {cum,total}=routeIndex(points);
  return {samples:points.map((p,i)=>({distance:cum[i],altitude:p.altitude})),
    gain:climb(points.map(p=>p.altitude).filter(Number.isFinite)).gain,recorded:true,total};
}

// Keep the previous profile for the same document and line during the edit
// debounce and request. A failed request switches that geometry to fallback.
export function paceProfiles() {
  const byGeometry=new Map(), byDocument=new WeakMap();
  return {
    set(key,profile){
      byGeometry.delete(key);byGeometry.set(key,profile);
      if(byGeometry.size>20)byGeometry.delete(byGeometry.keys().next().value);
    },
    get(doc,points,line=''){
      const key=geometryKey(points),exact=byGeometry.get(key);
      let lines=byDocument.get(doc);
      if(!lines){lines=new Map();byDocument.set(doc,lines);}
      const previous=lines.get(line);
      if(exact){
        if(previous?.profile!==exact)lines.set(line,{key,profile:exact,distance:distance(points)});
        return exact;
      }
      if(points.length>1&&points.every(p=>Number.isFinite(p.altitude))){
        const profile=recordedProfile(points);
        lines.set(line,{key,profile,distance:profile.total});
        return profile;
      }
      if(exact===null||points.length<2){lines.delete(line);return null;}
      if(previous?.key===key)return previous.profile;
      if(previous)return {...previous.profile,previousDistance:previous.distance};
    }
  };
}

export function routeEffort(points,profile,pace){
  if(points.length<2)return null;
  const total=distance(points);
  if(!(total>0))return null;
  if(profile?.samples){
    const effort=profileEffort(profile.samples,profile.previousDistance??total,pace);
    if(effort){
      if(profile.previousDistance){
        effort.distances=effort.distances.map(d=>d/profile.previousDistance*total);
        effort.approximate=true;
      }
      if(profile.recorded)effort.approximate=true;
      return effort;
    }
  }
  let heights=[{distance:0,altitude:0},{distance:total,altitude:0}];
  if(points.some(p=>Number.isFinite(p.altitude))){
    heights=recordedProfile(points).samples;
  }
  // A complete set of recorded heights is itself a profile. For a partial
  // set, use the known heights for altitude adjustment at zero grade.
  const flat=!points.every(p=>Number.isFinite(p.altitude));
  const effort=profileEffort(heights,total,pace,flat);
  if(effort)effort.approximate=true;
  return effort;
}

export function routeSchedule(route,fallback,profile,pace){
  const points=route?._main?.points??route?.points??[],pins=route?.checkpoints??[],origin=points[0]??pins[0]??fallback;
  let zone=null;
  // Without the zone table (its script did not load) times are simply not editable; the sheet still draws.
  try{if(origin)zone=globalThis.tzlookup?.(origin.lat,((origin.lng+180)%360+360)%360-180)??null;}catch{}
  const result={zone,steps:[],waypoints:[],effort:routeEffort(points,profile,pace),gain:profile?.gain??0};
  // A time that cannot be read (an old draft, a hand-edited import) counts as not set.
  const set=t=>Number.isFinite(Date.parse(t))?t:undefined,startTime=set(route?.startTime);
  if(!startTime&&!pins.some(p=>set(p.targetTime)))return result;
  const {index,along}=schedulePath(route,points),useDEM=profile?.samples?.some(p=>Number.isFinite(p.altitude)),samples=useDEM?profile.samples:points;
  if(!useDEM)result.gain=climb(points.map(p=>p.altitude).filter(Number.isFinite)).gain;
  // DEM profiles are sampled on a thinned path. Scale back to the editable route's distances.
  const scale=index.total/(samples.at(-1)?.distance||index.total||1);
  const dist=useDEM?samples.map(p=>p.distance*scale):index.cum;
  let peak=-1;
  for(let i=0;i<samples.length;i++)if(Number.isFinite(samples[i].altitude)&&(peak<0||samples[i].altitude>samples[peak].altitude))peak=i;
  function cost(m){
    if(!result.effort)return null;
    const {distances,trailMs}=result.effort;
    let lo=0,hi=distances.length-1;
    while(hi-lo>1){const mid=(lo+hi)>>1;if(distances[mid]<=m)lo=mid;else hi=mid;}
    return Math.round(trailMs[lo]+(m-distances[lo])/(distances[hi]-distances[lo])*(trailMs[hi]-trailMs[lo]));
  }
  const stops=[];
  function add(label,distance,time){if(!time&&!result.effort)return;const stop={label,distance,time,cost:cost(distance),approximate:!time&&!!result.effort?.approximate};stops.push(stop);return stop;}
  if(startTime||index.total)add(startTime?'Start':'Estimated start',0,startTime);
  pins.forEach((p,i)=>{
    const target=set(p.targetTime);
    if(index.total||target)result.waypoints[i]=add(p.name||'Waypoint '+(i+1),along(p),target);
  });
  if(points.length>1){
    const back=route._main?route._main.outAndBack:route.outAndBack;
    if(back)add('Turnaround',index.cum[Math.floor((points.length-1)/2)]);
    else if(peak>0&&peak<samples.length-1)add('Summit',dist[peak]);
    add(back?'Return':'Finish',index.total);
  }
  stops.sort((a,b)=>a.distance-b.distance);
  // Scale pace between explicit targets. Outside them use the usual walking estimate.
  const anchors=stops.filter(s=>s.time);
  let previous,next=0,last=-Infinity;
  for(const stop of stops){
    const anchor=previous??anchors[next],ahead=anchors[next];
    let at=Date.parse(anchor.time)+stop.cost-anchor.cost;
    if(stop.time){at=Date.parse(stop.time);previous=stop;next++;}
    else if(previous&&ahead&&ahead.cost>previous.cost&&Date.parse(ahead.time)>=Date.parse(previous.time)){
      at=Date.parse(previous.time)+(Date.parse(ahead.time)-Date.parse(previous.time))*(stop.cost-previous.cost)/(ahead.cost-previous.cost);
    }
    stop.conflict=at<last;last=at;
    stop.time=new Date(Math.round(at)).toISOString();
  }
  // Co-located stops at the same instant share a tick. Keep explicit times even after a reversal.
  for(const stop of stops){
    const last=result.steps.at(-1);
    if(last?.time===stop.time&&Math.abs(last.distance-stop.distance)<1){last.label+=' / '+stop.label;last.approximate&&=stop.approximate;}
    else result.steps.push({...stop});
  }
  return result;
}
