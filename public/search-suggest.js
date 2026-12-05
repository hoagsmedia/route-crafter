// Search suggestions while typing: categories and their icons, ranking and dedupe, the names in the loaded vector
// tiles, and how many rows fit. Shared by the server (GET /api/search/suggest) and the browser; no browser globals here.

export const CATEGORIES={trail:'Trail',peak:'Mountain','national-park':'National park',park:'Park',wilderness:'Wilderness',
  ranger:'Ranger station',campground:'Campground',trailhead:'Trailhead',water:'Lake / water',place:'Town / place',coordinates:'Coordinates',other:'Place'};
// Stroke icons drawn like the app's others (24 × 24, currentColor, round caps). Constant markup only, never a name.
export const ICONS={
  trail:'<path d="M4 20c3-1 4-4 7-5s6-2 7-5 1-4 2-5" stroke-dasharray="2.5 3"/>',
  peak:'<path d="M2.5 20 9.5 7l4 6.5 2.5-3.5 5.5 10z"/><path d="m7.6 10.6 1.9 1.4 1.7-1.6"/>',
  'national-park':'<path d="M12 2.5 6.5 10h3L5 16h14l-4.5-6h3z"/><path d="M12 16v5"/>',
  park:'<circle cx="12" cy="9" r="5.5"/><path d="M12 14.5V21M9 21h6"/>',
  wilderness:'<path d="M8 4 3.5 13h9z"/><path d="M8 13v6"/><path d="M16.5 8 12.5 16h8z"/><path d="M16.5 16v3"/>',
  ranger:'<path d="M3.5 11 12 4l8.5 7"/><path d="M6 9.5V20h12V9.5"/><path d="M10 20v-5h4v5"/>',
  campground:'<path d="M2.5 20h19"/><path d="M12 4 4 20M12 4l8 16"/><path d="m9.5 20 2.5-6 2.5 6"/>',
  trailhead:'<path d="M12 21V3"/><path d="M12 5h6.5L21 7.5 18.5 10H12"/><path d="M12 12H5.5L3 14.5 5.5 17H12"/>',
  water:'<path d="M3 9.5c1.5-1.3 3-1.3 4.5 0s3 1.3 4.5 0 3-1.3 4.5 0 3 1.3 4.5 0"/><path d="M3 15c1.5-1.3 3-1.3 4.5 0s3 1.3 4.5 0 3-1.3 4.5 0 3 1.3 4.5 0"/>',
  place:'<path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>',
  coordinates:'<path d="M12 3v4M12 17v4M3 12h4M17 12h4"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.2"/>',
  other:'<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="1.5"/>'};
export const iconSVG=c=>`<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[c]||ICONS.other}</svg>`;
// How far a pick zooms in: a peak or trailhead close up, a park or wilderness as a whole.
export const ZOOM={trail:14,peak:14,'national-park':10,park:12,wilderness:11,ranger:15,campground:15,trailhead:15,water:13,place:12,coordinates:15,other:13};

/** Lower case, no accents or punctuation; "Mount" and "Saint" as "mt" and "st", so near-identical names compare equal. */
export const normalize=s=>String(s??'').normalize('NFD').replace(/[̀-ͯ]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim()
  .replace(/\bmount\b/g,'mt').replace(/\bsaint\b/g,'st');
/** How well a name matches (both normalized): 0 the same, 1 starts with it, 2 a word starts with it, 3 every query
 *  word starts a word, 4 contains it, -1 no match. */
export function matchScore(name,q){
  if(!q||!name)return -1;if(name===q)return 0;if(name.startsWith(q))return 1;
  if(name.includes(' '+q))return 2;
  const words=name.split(' '),parts=q.split(' ');
  if(parts.length>1&&parts.every(p=>words.some(w=>w.startsWith(p))))return 3;
  return name.includes(q)?4:-1;}

// A name says more than a source's type: "Yosemite National Park" is a national park whatever the record calls it.
export function nameCategory(name,fallback='other'){
  const n=String(name||'');
  if(/\bnational park\b/i.test(n))return 'national-park';
  if(/\bwilderness\b/i.test(n))return 'wilderness';
  if(/\branger station\b|\bvisitor (center|centre)\b|\branger district\b/i.test(n))return 'ranger';
  if(/\btrail ?head\b/i.test(n))return 'trailhead';
  if(/\b(state|county|regional|city) park\b/i.test(n))return 'park';
  if(/\bcamp ?ground\b/i.test(n))return 'campground';
  return fallback;}
// GeoNames feature codes (Open-Meteo geocoding results carry them).
const GEONAMES={peak:'MT MTS PK PKS HLL HLLS VLC RDGE MESA BUTE CLF SPUR CRTR NTK',water:'LK LKS LKN LKI LKO RSV PND PNDS LGN BAY STM STMS SPNG FLLS GLCR CRKT',
  park:'PRK RESN RESF RESW RESV AREA GDN',trail:'TRL',campground:'CMP',ranger:'STNF'};
const CODE=new Map(Object.entries(GEONAMES).flatMap(([c,codes])=>codes.split(' ').map(code=>[code,c])));
export function geonamesCategory(code,name){
  const c=String(code||'').toUpperCase(),base=CODE.get(c)||(/^(PPL|ADM)/.test(c)?'place':'other');
  // A name wins only where it is more specific (a park called a national park); a town named "Wilderness" stays a town.
  return base==='park'||base==='other'?nameCategory(name,base):base;}
/** Recreation.gov (RIDB) records: {category, kind} where kind is the record's own type when the category is broad. */
export function ridbCategory(p){
  if(p.kind==='recarea')return {category:nameCategory(p.name,'park'),kind:'Recreation area'};
  if(p.kind==='permit-entrance')return {category:nameCategory(p.name,'trailhead'),kind:'Permit entry point'};
  if(p.type==='Campground')return {category:'campground'};
  const c=nameCategory(p.name,/\btrails?\b/i.test(p.name)?'trail':'other');
  return c==='other'?{category:c,kind:p.type||'Recreation.gov'}:{category:c};}
// Protomaps vector tile kinds (pois, landuse) and their categories.
const TILE_KINDS={water:'water',mud:'water',peak:'peak',volcano:'peak',national_park:'national-park',park:'park',nature_reserve:'park',protected_area:'park',
  forest:'park',camp_site:'campground',ranger_station:'ranger',lake:'water',reservoir:'water',pond:'water',locality:'place',village:'place',town:'place',city:'place',hamlet:'place'};
export const tileCategory=(layer,props={})=>layer==='trails'&&props.kind==='parking'?'other':layer==='trails'||layer==='roads'?nameCategory(props.name,'trail')
  :nameCategory(props.name,TILE_KINDS[props.kind]||(layer==='water'?'water':'other'));

/** Great-circle distance in metres. */
export function metres(a,b){const r=Math.PI/180,dl=(b.lat-a.lat)*r,dn=(b.lng-a.lng)*r,
  h=Math.sin(dl/2)**2+Math.cos(a.lat*r)*Math.cos(b.lat*r)*Math.sin(dn/2)**2;return 2*6371008.8*Math.asin(Math.min(1,Math.sqrt(h)));}
const valid=p=>Number.isFinite(p?.lat)&&Number.isFinite(p?.lng);

/** Best first, at most `limit`: how well the name matches (an exact or leading match before a match inside a word), then
 *  distance from `center` (a {lat,lng} or null). A near-identical name within ~1 km of one already kept is dropped; a
 *  more specific category from the dropped one is kept. `fuzzy` items (a provider's own matches) never drop out. */
// "lake", "lakes" (and ponds, reservoirs) alone: every lake near you, nearest first, not names containing "lake".
export const isLakeQuery=q=>/^(lakes?|ponds?|reservoirs?)$/.test(normalize(q));
/** Distance (metres) from a line — a selected trail or route, [{lat,lng}] — sampled to at most `most` points. */
export function nearLine(points,most=400){
  const pts=points.filter(valid),step=Math.max(1,Math.ceil(pts.length/most)),sample=pts.filter((_,i)=>i%step===0);
  if(pts.length&&sample.at(-1)!==pts.at(-1))sample.push(pts.at(-1));
  return p=>{let best=Infinity;for(const q of sample){const d=metres(p,q);if(d<best)best=d;}return best;};
}
/** Lakes nearest first (by `far`), one per name within 1 km, each with its distance. */
export function nearestFirst(items,far,limit=8){
  const out=[];
  for(const it of items.filter(i=>i&&valid(i)&&typeof i.name==='string'&&i.name.trim()).map(i=>({it:i,d:far(i)})).sort((a,b)=>a.d-b.d)){
    if(out.some(o=>normalize(o.it.name)===normalize(it.it.name)&&metres(o.it,it.it)<1000))continue;
    out.push(it);if(out.length>=limit)break;}
  return out.map(({it,d})=>({...it,category:'water',distance:Math.round(d)}));
}

// `far`: optional distance for ordering and display (from a selected trail); else the distance from `center`.
export function rankSuggestions(items,q,center,limit=12,far=null){
  const nq=normalize(q),out=[];if(!nq)return out;
  const scored=[];
  for(const it of items){if(!it||!valid(it)||typeof it.name!=='string'||!it.name.trim())continue;
    const key=normalize(it.name);let s=matchScore(key,nq);if(s<0){if(!it.fuzzy)continue;s=5;}
    scored.push({it,key,tier:s<=1?0:s<=3?1:2,s,d:far?far(it):valid(center)?metres(center,it):null});}
  scored.sort((a,b)=>a.tier-b.tier||(a.d??0)-(b.d??0)||a.s-b.s);
  for(const x of scored){
    const twin=out.find(o=>o.key===x.key&&metres(o.item,x.it)<1000);
    if(twin){if(twin.item.category==='other'&&x.it.category&&x.it.category!=='other')twin.item={...twin.item,category:x.it.category,kind:x.it.kind};continue;}
    if(out.length<limit)out.push({key:x.key,item:x.it,d:x.d});}
  return out.map(({item,d})=>({...item,category:CATEGORIES[item.category]?item.category:'other',...(d==null?{}:{distance:Math.round(d)})}));
}

/** How many suggestion rows to show: about 40% of the visible height (visualViewport, so not behind the iPhone keyboard)
 *  less the search box, 3 to 8 rows; never more than fit between the box (its bottom at `top`) and the screen's end. */
export function suggestRows({height,top=0,box=52,row=52,share=.4,min=3,max=8,gap=16}){
  if(!(height>0)||!(row>0))return min;
  const want=Math.max(min,Math.min(max,Math.floor((height*share-box)/row))),fit=Math.floor((height-top-gap)/row);
  return Math.max(1,Math.min(want,fit));
}

// ---- Names in the vector tiles already loaded (no network): trails, parks, peaks, water, towns ----
const TRAIL_KINDS=['path','footway','bridleway','track','steps','cycleway'];
// Lake names are label points (kind 'water'; a desert dry lake is 'mud').
const POI_KINDS=['peak','volcano','national_park','park','nature_reserve','protected_area','forest','camp_site','ranger_station','water','mud'];
// A point for a feature: a point itself, the middle of a line, the average of a polygon's outer ring (sampled).
export function featurePoint(g){
  if(!g)return null;const c=g.coordinates;
  const avg=ring=>{const step=Math.max(1,Math.floor(ring.length/32));let x=0,y=0,n=0;for(let i=0;i<ring.length;i+=step){x+=ring[i][0];y+=ring[i][1];n++;}return n?[x/n,y/n]:null;};
  const p=g.type==='Point'?c:g.type==='MultiPoint'?c[0]:g.type==='LineString'?c[c.length>>1]:g.type==='MultiLineString'?c[0]?.[c[0].length>>1]
    :g.type==='Polygon'?avg(c[0]||[]):g.type==='MultiPolygon'?avg(c[0]?.[0]||[]):null;
  return Array.isArray(p)&&Number.isFinite(p[0])&&Number.isFinite(p[1])?{lat:p[1],lng:p[0]}:null;}
/** Suggestions from the tiles a MapLibre map has loaded. `cap` bounds the features read (a wide view holds many). */
export function tileSuggestions(maps,q,{center=null,cap=600}={}){
  const needle=String(q||'').trim().toLowerCase();if(needle.length<2)return [];
  const named=['in',needle,['downcase',['to-string',['coalesce',['get','name'],'']]]];
  const asks=[['protomaps','pois',['all',['in',['get','kind'],['literal',POI_KINDS]],named]],['protomaps','landuse',['all',['in',['get','kind'],['literal',POI_KINDS]],named]],
    ['protomaps','water',named],['protomaps','places',named],['protomaps','roads',['all',['in',['get','kind_detail'],['literal',TRAIL_KINDS]],named]],['rctrails','trails',named]];
  const best=new Map();let read=0;
  for(const ml of maps){if(!ml?.getSource)continue;
    for(const [source,sourceLayer,filter] of asks){if(read>=cap)break;
      let feats;try{if(!ml.getSource(source))continue;feats=ml.querySourceFeatures(source,{sourceLayer,filter});}catch{continue;}
      for(const f of feats){if(read++>=cap)break;const name=f.properties?.name;if(typeof name!=='string'||!name.trim())continue;
        const category=tileCategory(sourceLayer,f.properties),key=category+'|'+name;
        // One feature is cut into many pieces across tiles: keep one per name and category, the piece nearest the centre.
        const p=featurePoint(f.geometry);if(!p)continue;const d=valid(center)?metres(center,p):0,had=best.get(key);
        if(!had||d<had.d)best.set(key,{d,item:{name:name.slice(0,200),lat:p.lat,lng:p.lng,category,region:'',source:'map'}});}}}
  return [...best.values()].map(b=>b.item);
}

// Map links pasted into search: the place's own point first, then the query or view point.
// Google (!3d…!4d…, q=/query=/destination=/ll=, @lat,lng), Apple (ll=, q=, coordinate=, sll=), OSM (mlat/mlon, #map=z/lat/lng),
// CalTopo (#ll=) and geo: URIs. Returns null when the text is not a link, '' for a link without coordinates.
function linkCoordinates(s){
  if(!/^(?:https?:\/\/|geo:|(?:www\.)?[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\/)/i.test(s))return null;
  let t=s;try{t=decodeURIComponent(s.replace(/\+/g,' '));}catch{}
  const num=String.raw`[-+]?\d+(?:\.\d+)?`,pair=String.raw`(${num})\s*,\s*(${num})`;
  const tries=[new RegExp(`!3d(${num})!4d(${num})`),new RegExp(`^geo:${pair}`,'i'),
    new RegExp(`[?&#](?:q|query|destination|daddr|ll|sll|coordinate|center)=(?:loc:)?${pair}`,'i'),new RegExp(`@${pair}`),
    new RegExp(`[?&]mlat=(${num})&mlon=(${num})`,'i'),new RegExp(String.raw`#map=\d+(?:\.\d+)?\/(${num})\/(${num})`,'i')];
  for(const re of tries){const m=t.match(re);if(m)return `${m[1]}, ${m[2]}`;}
  return '';}
// Text as map apps copy it: brackets (Google's "(35.54, -116.16)"), labels ("Lat: 35.54, Long: -116.16"),
// typographic minus signs and spaces, a trailing full stop, and decimal commas ("35,54 -116,16").
function coordinateText(text){
  let s=String(text??'').replace(/[  -​  　]/g,' ').replace(/[−‐-–﹣－]/g,'-').trim();
  const link=linkCoordinates(s);if(link!==null)return link;
  s=s.replace(/\b(?:lat(?:itude)?|long(?:itude)?|lng|lon)\b\s*[:=]?/gi,' ').replace(/[()[\]{}<>]/g,' ').replace(/[.\s]+$/,'').trim();
  const comma=s.match(/^([-+]?\d+),(\d+)\s*[;\s]\s*([-+]?\d+),(\d+)$/);
  return comma?`${comma[1]}.${comma[2]} ${comma[3]}.${comma[4]}`:s;}
// Coordinates typed or pasted into search: decimal ("37.12788, -118.42953"), with degree signs and hemisphere letters
// ("37.12788° N, 118.42953° W", "N37.12788 W118.42953"), degrees and decimal minutes ("N 37° 07.673' W 118° 25.772'"),
// degrees, minutes and seconds ("37°07'40.4"N 118°25'46.3"W"), or a map link.
// Letters set the sign and may put longitude first. Returns {lat,lng}, {error} when off the map, or null when not coordinates.
export function parseCoordinates(text){
  const s=coordinateText(text).toUpperCase().replace(/[′’']/g,"'").replace(/[″”"]|''/g,'"').replace(/º/g,'°');
  if(!/\d/.test(s)||/[A-Z]/.test(s.replace(/[NSEW]/g,'')))return null;
  // Leading hemisphere letters ("N 35° 32.535' W 116° 09.807'"): the W belongs to the longitude, not after the latitude.
  const part=String.raw`([NSEW])?\s*([-+]?\d+(?:\.\d+)?)\s*°?\s*(?:(\d+(?:\.\d+)?)\s*'?\s*)?(?:(\d+(?:\.\d+)?)\s*"?\s*)?`+(/^[NSEW]/.test(s)?'()':'([NSEW])?');
  const m=s.match(new RegExp(`^${part}\\s*[,;\\s]\\s*${part}$`));if(!m)return null;
  const read=(pre,d,mi,se,post)=>{const h=pre||post,deg=Number(d),mins=mi===undefined?0:Number(mi),secs=se===undefined?0:Number(se);
    if((mi!==undefined||se!==undefined)&&(!Number.isInteger(Math.abs(deg))||mins>=60||secs>=60))return null;
    if(pre&&post)return null;
    let v=Math.abs(deg)+mins/60+secs/3600;if(deg<0||Object.is(deg,-0))v=-v;if(h==='S'||h==='W')v=-Math.abs(v);
    return {v,axis:h==='N'||h==='S'?'lat':h==='E'||h==='W'?'lng':null,signed:deg<0};};
  const a=read(m[1],m[2],m[3],m[4],m[5]),b=read(m[6],m[7],m[8],m[9],m[10]);if(!a||!b)return null;
  if(a.axis&&a.axis===b.axis)return null;
  const [lat,lng]=a.axis==='lng'||b.axis==='lat'?[b.v,a.v]:[a.v,b.v];
  if(!Number.isFinite(lat)||!Number.isFinite(lng))return null;
  if(Math.abs(lat)>85||Math.abs(lng)>180)return {error:'Those coordinates are off the map.'};
  return {lat:+lat.toFixed(6),lng:+lng.toFixed(6)};
}
