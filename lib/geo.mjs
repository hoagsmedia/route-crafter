import {bookmarkIconId} from '../public/bookmark-icons.js';
import {permitFields} from './permits.mjs';
import {distance,polygonArea,trackDistance} from '../public/geo.js';
// One haversine length and one spherical area, shared with the browser.
export {distance,polygonArea};
import {routePath} from '../public/route-edit.js';
// Trail names a routed leg follows (for naming routes): kept only when well-formed; anything else is dropped, not refused.
// A pause's walked: metres the iPhone's step counter measured while recording was paused (to check a filled gap).
const validWalked=m=>Number.isFinite(m)&&m>=0&&m<=200000;
// Times are stored as sent, so only strings: Date.parse also takes numbers and arrays, which the iPhone cannot decode.
const validTime=t=>typeof t==='string'&&t.length<=100&&Number.isFinite(Date.parse(t));
// Assumed stretches of a hike (a filled "forgot to resume" gap): point index ranges, in order, not overlapping.
const ASSUMED_SOURCES=['outAndBack','route','history','trails','straight'];
const validAssumed=(list,n)=>Array.isArray(list)&&list.length>0&&list.length<=50&&list.every((r,i)=>r&&Number.isInteger(r.from)&&Number.isInteger(r.to)&&r.from>=0&&r.from<r.to&&r.to<n&&ASSUMED_SOURCES.includes(r.source)&&(!i||r.from>=list[i-1].to));
const validPeaks=t=>Array.isArray(t)&&t.length<=20&&t.every(x=>x&&typeof x.name==='string'&&x.name.length>0&&x.name.length<=100&&(x.ele===undefined||Number.isFinite(x.ele)));
const validTrails=t=>Array.isArray(t)&&t.length<=20&&t.every(x=>x&&typeof x.name==='string'&&x.name.length>0&&x.name.length<=100&&Number.isFinite(x.m)&&x.m>=0);
// Route points joined by legs (a planned route, or one person's own line in a route planned together): checked, then
// reduced to the stored fields. A line just started may have no points yet; a route's own routing always has some.
// Index ranges into a leg's points ([from,to], from<to), in order: rough (unmaintained) stretches. Malformed ones are
// dropped, not refused: they only change how the line is drawn.
const validRanges=(list,n,max)=>Array.isArray(list)&&list.length>0&&list.length<=max&&list.every((r,i)=>Array.isArray(r)&&r.length===2&&Number.isInteger(r[0])&&Number.isInteger(r[1])&&r[0]>=0&&r[0]<r[1]&&r[1]<n&&(!i||r[0]>=list[i-1][1]));
const MAX_GAP=60000,GAP_ERROR='Route points can be at most 60 km apart. Add a point between.';
// A straight leg (two points: Point draw, or a snapped leg that found no trail) longer than MAX_GAP that the stored
// version did not already have. Only new ones are refused: a route saved before the rule, or someone else's old line,
// never blocks a save. Recorded and imported tracks (many points, maybe with GPS gaps) are not straight legs.
const straightLegs=d=>[...(d?.routing?.legs||[]),...(d?.lines||[]).flatMap(l=>l.routing?.legs||[])].filter(l=>l.points?.length===2);
const legKey=l=>l.points.map(p=>p.lat.toFixed(6)+','+p.lng.toFixed(6)).sort().join(';');
export function checkNewGaps(value,before){const had=new Set(straightLegs(before).map(legKey));
  if(straightLegs(value).some(l=>distance(l.points)>MAX_GAP&&!had.has(legKey(l))))throw Error(GAP_ERROR);}
function checkRouting(routing){
  if(!Array.isArray(routing.anchors)||routing.anchors.length>500||!Array.isArray(routing.legs)||routing.legs.length!==Math.max(0,routing.anchors.length-1))throw Error('Invalid routing anchors.');
  for(const p of routing.anchors)if(!validCoordinate(p))throw Error('Invalid routing anchor.');
  for(const [i,leg] of routing.legs.entries()){if(Array.isArray(leg.points)&&leg.points.length>=2&&validCoordinate(leg.points[0])&&validCoordinate(leg.points.at(-1))&&(distance([leg.points[0],routing.anchors[i]])>2||distance([leg.points.at(-1),routing.anchors[i+1]])>2))throw Error('Invalid routing segment: it does not meet its route points.');
    if(!['snap','point'].includes(leg.mode)||!Array.isArray(leg.points)||leg.points.length<2||leg.points.length>100000||leg.points.some(p=>!validCoordinate(p)))throw Error('Invalid routing segment.');
    if(leg.offTrail!==undefined&&(!Array.isArray(leg.offTrail)||leg.offTrail.length>4||leg.offTrail.some(r=>!Array.isArray(r)||r.length!==2||!Number.isInteger(r[0])||!Number.isInteger(r[1])||r[0]<0||r[0]>=r[1]||r[1]>=leg.points.length)))throw Error('Invalid off-trail section.');}
  return routing.legs.reduce((n,l)=>n+l.points.length,0);
}
const cleanRouting=routing=>({anchors:routing.anchors.map(p=>({lat:p.lat,lng:p.lng})),legs:routing.legs.map(l=>({mode:l.mode,points:l.points.map(p=>({lat:p.lat,lng:p.lng})),...(l.offTrail?{offTrail:l.offTrail.map(r=>[r[0],r[1]])}:{}),...(validRanges(l.rough,l.points.length,500)?{rough:l.rough.map(r=>[r[0],r[1]])}:{}),...(validTrails(l.trails)?{trails:l.trails.map(t=>({name:t.name,m:Math.round(t.m)}))}:{}),...(validPeaks(l.peaks)?{peaks:l.peaks.map(p=>({name:p.name,...(Number.isFinite(p.ele)?{ele:p.ele}:{})}))}:{})}))});
// People planning a route together each draw their own line beside it until they join it in. Who drew each line is
// the server's to record; here only its shape is checked.
function cleanLines(lines){
  if(lines===undefined)return undefined;
  if(!Array.isArray(lines)||lines.length>20)throw Error('Invalid planning lines.');
  const ids=new Set();
  return lines.map(l=>{if(!l||typeof l.id!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(l.id)||ids.has(l.id)||!l.routing)throw Error('Invalid planning line.');ids.add(l.id);checkRouting(l.routing);return {id:l.id,routing:cleanRouting(l.routing)};});
}
// A waypoint's own id (kept through renames and moves, so two people's edits to one waypoint merge as one).
const validId=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,40}$/.test(id);
// Accept only unambiguous instants, including civil dates that really exist.
export function isoInstant(value){
  const m=typeof value==='string'&&/^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if(!m)return NaN;
  const day=new Date(m[1]+'T00:00:00Z');
  return Number.isFinite(+day)&&day.toISOString().startsWith(m[1])?Date.parse(value):NaN;
}
function scheduleField(value,key,activity){
  if(activity||value[key]==null)return {};
  const ms=isoInstant(value[key]);
  if(!Number.isFinite(ms))throw Error(key==='startTime'?'Invalid hike start time.':'Invalid waypoint target time.');
  return {[key]:new Date(ms).toISOString()};
}
export function validateDocument(value, activity = false) {
  if (!value || typeof value !== 'object' || typeof value.name !== 'string' || !value.name.trim() || value.name.length > 120) throw new Error('A name of 1–120 characters is required.');
  // A planned route may still be blank (saved to share and plan it together); a recorded hike always has a track.
  if (!Array.isArray(value.points) || value.points.length === 1 || value.points.length < (activity ? 2 : 0) || value.points.length > 100000) throw new Error(activity ? 'A hike needs 2–100,000 points.' : 'A route needs no points yet, or 2–100,000.');
  for (const p of value.points) {
    if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lng) || Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180) throw new Error('Invalid coordinates.');
    if (p.time !== undefined && !validTime(p.time)) throw new Error('Invalid point timestamp.');
    if (p.altitude !== undefined && p.altitude !== null && !Number.isFinite(p.altitude)) throw new Error('Invalid altitude.');
  }
  const checkpoints = value.checkpoints ?? [];
  if (!Array.isArray(checkpoints) || checkpoints.length > 1000 || checkpoints.some(p => !p || !Number.isFinite(p.lat) || !Number.isFinite(p.lng) || Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180 || typeof p.name !== 'string' || p.name.length > 120)) throw new Error('Invalid waypoints.');
  if (activity && (!validTime(value.startedAt) || !validTime(value.endedAt) || Date.parse(value.endedAt) < Date.parse(value.startedAt))) throw new Error('Invalid activity times.');
  const activityType=activity?(value.activityType??value.sport):null;
  if(activityType!=null&&(typeof activityType!=='string'||activityType.length>80))throw Error('Invalid activity type.');
  // Pause/Resume intervals on a recorded track: ordered, non-overlapping, inside the activity's start and end.
  const pauses=activity?value.pauses??[]:[];
  if(!Array.isArray(pauses)||pauses.length>1000)throw Error('Invalid pauses.');
  // A present but malformed assumed list is refused, not dropped: dropping it would store guessed points as recorded.
  if(activity&&value.assumed!=null&&!(Array.isArray(value.assumed)&&value.assumed.length===0)&&!validAssumed(value.assumed,value.points.length))throw Error('Invalid assumed (filled-in) sections.');
  let previousEnd=-Infinity;for(const p of pauses){const from=Date.parse(p?.from),to=Date.parse(p?.to);
    if(!validTime(p?.from)||!validTime(p?.to)||to<from||from<previousEnd||from<Date.parse(value.startedAt)||to>Date.parse(value.endedAt))throw Error('Invalid pauses.');previousEnd=to;}
  // An empty routing is a blank route: stored without one.
  const routing=!activity&&value.routing?.anchors?.length===0&&value.routing.legs?.length===0?undefined:value.routing;
  // The route's legs and every planning line's share one size limit.
  const lines=activity?undefined:cleanLines(value.lines);
  if(routing&&routing.anchors?.length===0)throw Error('Invalid routing anchors.');
  // The limit holds with or without the route's own routing (a hand-drawn route can still carry lines).
  if((routing?checkRouting(routing):0)+(lines||[]).reduce((n,l)=>n+l.routing.legs.reduce((m,g)=>m+g.points.length,0),0)>100500)throw Error('Route geometry is too large.');
  // A routed route's path is its legs (and the way back for an out & back): stored from them, so the saved line and the
  // editable legs can never disagree, and a save can never store a shortcut its legs do not take.
  const keep=p => ({lat:p.lat,lng:p.lng,...(activity&&Number.isFinite(p.terrainAltitude)?{terrainAltitude:p.terrainAltitude}:{}),...(activity&&Number.isFinite(p.speed)?{speed:p.speed}:{}),...(activity&&Number.isFinite(p.accuracy)?{accuracy:p.accuracy}:{}),...(p.time ? {time:p.time}:{}),...(Number.isFinite(p.altitude) ? {altitude:p.altitude}: {})}),clean=!activity&&routing?cleanRouting(routing):null;
  // A point the route already had keeps its height and time (a route saved from a recorded hike). Passing the same spot
  // again (the way back of an out & back, a loop's end) keeps the height but not the time, so times never run backwards.
  const known=new Map();if(clean)for(const p of value.points)if(!known.has(p.lat+','+p.lng))known.set(p.lat+','+p.lng,keep(p));
  const again=new Set(),path=clean?routePath(clean,value.outAndBack===true).map(p=>{const k=p.lat+','+p.lng,had=known.get(k);if(!had)return {lat:p.lat,lng:p.lng};if(!again.has(k)){again.add(k);return had;}const {time:_,...rest}=had;return rest;}):null;
  // A route with routing has a line: two or more points along its legs. Only a route without one may be blank.
  if(path&&(path.length<2||path.length>100000))throw new Error('A route needs 2–100,000 points.');
  return { ...metadata(value),...scheduleField(value,'startTime',activity),...(!activity?permitFields(value):{}),name: value.name.trim(), points: path || value.points.map(keep), checkpoints: checkpoints.map((p,i)=>({...(validId(p.id)&&checkpoints.findIndex(q=>q.id===p.id)===i?{id:p.id}:{}),lat:p.lat,lng:p.lng,name:p.name,...scheduleField(p,'targetTime',activity),...(p.guide===false?{guide:false}:{})})), distance: activity ? trackDistance(value.points, pauses) : distance(path||value.points),...(!activity&&value.outAndBack===true?{outAndBack:true}:{}),...(!activity&&['day','overnight'].includes(value.trip)?{trip:value.trip}:{}),...(!activity&&value.draft===true?{draft:true}:{}),...(clean?{routing:clean}:{}),...(lines?.length?{lines}:{}), ...(activity ? { elevationSource: value.elevationSource==='barometer'&&['ios','healthkit'].includes(value.source)&&value.points.some(p=>Number.isFinite(p.altitude))?'barometer':'terrain', ...(activityType?.trim()?{activityType:activityType.trim()}:{}), startedAt: value.startedAt, endedAt: value.endedAt, routeId: typeof value.routeId === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value.routeId) ? value.routeId : null, source: ['healthkit','ios','browser','import'].includes(value.source) ? value.source : 'ios', ...(validTime(value.trimmedAt) ? {trimmedAt: value.trimmedAt} : {}), ...(typeof value.watchTrack === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value.watchTrack) ? {watchTrack: value.watchTrack} : {}), ...(pauses.length ? {pauses: pauses.map(p => ({from: p.from, to: p.to, ...(validWalked(p.walked) ? {walked: Math.round(p.walked)} : {})}))} : {}), ...(validAssumed(value.assumed, value.points.length) ? {assumed: value.assumed.map(r => ({from: r.from, to: r.to, source: r.source}))} : {}) } : {}) };
}
export function validCoordinate(p){return !!p&&Number.isFinite(p.lat)&&Number.isFinite(p.lng)&&Math.abs(p.lat)<=85&&Math.abs(p.lng)<=180;}
export function metadata(v){
  for(const [key,max] of [['notes',8000],['folder',120]])if(v[key]!==undefined&&(typeof v[key]!=='string'||v[key].length>max))throw Error(`Invalid ${key}.`);
  if(v.color!==undefined&&!/^#[0-9a-f]{6}$/i.test(v.color))throw Error('Invalid color.');
  if(v.weight!==undefined&&(!Number.isInteger(v.weight)||v.weight<1||v.weight>12))throw Error('Invalid line weight.');
  return {notes:v.notes||'',folder:v.folder||'',color:v.color||'#274e3c',weight:v.weight||4,dashed:v.dashed===true};
}
export function validateMarkup(v){
  if(!v||typeof v.name!=='string'||!v.name.trim()||v.name.length>120||!['waypoint','line','area'].includes(v.type))throw Error('Invalid bookmark, line or area.');
  if(!Array.isArray(v.points)||v.points.length<({waypoint:1,line:2,area:3}[v.type])||v.points.length>5000||v.points.some(p=>!validCoordinate(p))||(v.type==='waypoint'&&v.points.length!==1))throw Error('Invalid '+({waypoint:'bookmark',line:'line',area:'area'})[v.type]+' geometry.');
  if(v.photo&&(!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(v.photo)||v.photo.length>2800000))throw Error('Photo must be JPEG, PNG, or WebP under 2 MB.');
  const points=v.points.map(p=>({lat:p.lat,lng:p.lng}));
  return {...metadata(v),name:v.name.trim(),type:v.type,points,icon:bookmarkIconId(v.icon),photo:v.photo||'',distance:distance(points),area:v.type==='area'?polygonArea(points):0,...(v.hidden===true?{hidden:true}:{})};
}
