// GET /api/search/suggest: place names while typing. Local first (Recreation.gov places and wilderness names already on
// this server), merged with Open-Meteo geocoding (GeoNames, the provider named-place search already uses). Only the
// typed text goes to Open-Meteo; the map centre is used here for ranking and never sent on.
import {normalize,matchScore,rankSuggestions,geonamesCategory,ridbCategory} from '../public/search-suggest.js';

const LIMIT=12,LOCAL=40;
/** The checked query: q (2–100 characters) and an optional centre (both lat and lng, or neither). */
export function suggestQuery(params){
  const q=String(params.get('q')??'').trim();
  if(q.length<2||q.length>100)throw Error('Enter 2 to 100 characters.');
  const has=k=>String(params.get(k)??'').trim()!=='';
  if(!has('lat')&&!has('lng'))return {q,center:null};
  const lat=Number(params.get('lat')),lng=Number(params.get('lng'));
  if(!has('lat')||!has('lng')||!Number.isFinite(lat)||!Number.isFinite(lng)||Math.abs(lat)>90||Math.abs(lng)>180)throw Error('Invalid map centre.');
  return {q,center:{lat,lng}};
}

// Normalized names, rebuilt only when the underlying list is replaced (a refreshed file).
const indexes=new WeakMap();
function indexOf(list,build){let ix=indexes.get(list);if(!ix){ix=build(list);indexes.set(list,ix);}return ix;}
const ridbIndex=points=>{const areas=new Map(points.filter(p=>p.kind==='recarea').map(p=>[p.id,p.name]));
  return points.map(p=>{const {category,kind}=ridbCategory(p);
    return {key:normalize(p.name),item:{name:p.name,lat:p.lat,lng:p.lng,category,...(kind?{kind}:{}),region:p.kind==='permit-entrance'?[p.town,p.district].filter(Boolean).join(', '):areas.get(p.recarea)||'',source:'Recreation.gov'}};});};
const wildernessIndex=areas=>areas.map(a=>({key:normalize(a.name),item:{name:a.name,lat:(a.box[1]+a.box[3])/2,lng:(a.box[0]+a.box[2])/2,category:'wilderness',region:a.state||'',source:'Wilderness boundaries'}}));

/** Local places matching q, best first (at most LOCAL, so the merge stays small). */
export function localSuggestions(q,center,{recgov,wilderness}={}){
  const nq=normalize(q),hits=[];if(!nq)return hits;
  try{recgov?.load?.();if(recgov?.points?.length)for(const e of indexOf(recgov.points,ridbIndex))if(e.key.includes(nq.split(' ')[0])&&matchScore(e.key,nq)>=0)hits.push(e.item);}catch{}
  try{wilderness?.load?.();if(wilderness?.areas?.length)for(const e of indexOf(wilderness.areas,wildernessIndex))if(e.key.includes(nq.split(' ')[0])&&matchScore(e.key,nq)>=0)hits.push(e.item);}catch{}
  return rankSuggestions(hits,q,center,LOCAL);
}
/** Open-Meteo geocoding results as suggestions. */
export const geocodeSuggestions=results=>(Array.isArray(results)?results:[]).filter(r=>typeof r?.name==='string'&&Number.isFinite(r.latitude)&&Number.isFinite(r.longitude))
  .map(r=>({name:r.name.slice(0,200),lat:r.latitude,lng:r.longitude,category:geonamesCategory(r.feature_code,r.name),region:[r.admin1,r.country_code||r.country].filter(v=>typeof v==='string'&&v).join(', ').slice(0,120),source:'Open-Meteo',fuzzy:true}));

/** Named trails from the trail service (/names): one result per trail, with its extent so a pick can show all of it. */
export const trailSuggestions=results=>(Array.isArray(results)?results:[]).filter(r=>typeof r?.name==='string'&&r.name.trim()&&Number.isFinite(r.lat)&&Number.isFinite(r.lng))
  .map(r=>{const b=Array.isArray(r.bbox)&&r.bbox.length===4&&r.bbox.every(Number.isFinite)?r.bbox.map(Number):null;
    return {name:r.name.slice(0,200),lat:r.lat,lng:r.lng,category:'trail',region:typeof r.ref==='string'&&r.ref?r.ref.slice(0,40):'',...(b?{bbox:b}:{}),...(Number.isFinite(r.lengthKm)?{lengthKm:r.lengthKm}:{})};});

export async function suggestPlaces(params,{recgov,wilderness,geocode,trails}){
  const {q,center}=suggestQuery(params),local=localSuggestions(q,center,{recgov,wilderness});
  let remote=[],named=[],partial=false;
  // The trail service is optional (not every server has one, and an older one has no /names): no trails, not an error.
  await Promise.all([(async()=>{try{remote=geocodeSuggestions(await geocode(q));}catch{partial=true;}})(),
    (async()=>{try{named=trails?trailSuggestions(await trails(q,center)):[];}catch{}})()]);
  return {results:rankSuggestions([...named,...local,...remote],q,center,LIMIT),...(partial?{partial}:{})};
}
