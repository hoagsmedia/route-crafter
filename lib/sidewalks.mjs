// The City of San Diego's list of street segments with no sidewalk (its Build Better SD "Missing Sidewalks" layer).
// OpenStreetMap rarely says whether a city street has a sidewalk, so stretches of OSM roads that the City lists are
// tagged sidewalk=no before routing, and walking routes (walkCost in public/routing.js) lean away from them.
// Downloaded to this server at most monthly; nothing about your routes is sent.
const MISSING_SIDEWALKS_URL='https://webmaps.sandiego.gov/arcgis/rest/services/Hosted/BBSD___Missing_Sidewalks/FeatureServer/0/query?where=1%3D1&outFields=rd20full&outSR=4326&f=geojson&resultRecordCount=5000';
const MONTH=30*86400000,NEAR=20;// metres between the City's line and the OSM street's centre line
const ROADS=new Set(['primary','secondary','tertiary','unclassified','residential','service','living_street']);
// "ROSECRANS ST" and "Rosecrans Street" are the same street: compare names without their street-type word.
const TYPES=new Set(['ST','STREET','AV','AVE','AVENUE','BL','BLVD','BOULEVARD','DR','DRIVE','RD','ROAD','PL','PLACE','CT','COURT','LN','LANE','WY','WAY','PY','PKWY','PARKWAY','TR','TER','TERRACE','RA','RAMP','ML','MALL','CR','CIR','CIRCLE','HY','HWY','HIGHWAY','AL','ALY','ALLEY','WK','WALK','PT','POINT','SQ','LP','LOOP','RW','ROW']);
// The City abbreviates where OSM spells out ("05TH AV" / "5th Avenue", "W WASHINGTON" / "West Washington", "CAM DEL RIO" /
// "Camino del Rio"): directions are dropped (the 20 m distance check keeps North and South streets apart).
const DIRECTIONS=new Set(['N','S','E','W','NORTH','SOUTH','EAST','WEST']),WORDS={CAM:'CAMINO',MT:'MOUNT',AVD:'AVENIDA'};
export const baseName=s=>String(s||'').toUpperCase().replace(/[^A-Z0-9 ]/g,' ').split(/\s+/).filter(Boolean)
  .map((w,i,all)=>w==='ST'&&i<all.length-1?'SAINT':WORDS[w]||w.replace(/^0+(?=\d)/,''))
  .filter(w=>!TYPES.has(w)&&!DIRECTIONS.has(w)).join(' ');
// The street-type word, spelled one way ("AV", "Avenue" → AVE), or '' when the name has none. "VOLTAIRE ST" on the
// City's list must not mark OSM's "Voltaire Court" beside it.
const TYPE={STREET:'ST',AV:'AVE',AVENUE:'AVE',BL:'BLVD',BOULEVARD:'BLVD',DRIVE:'DR',ROAD:'RD',PLACE:'PL',COURT:'CT',LANE:'LN',WY:'WAY',
  PY:'PKWY',PARKWAY:'PKWY',TR:'TER',TERRACE:'TER',CR:'CIR',CIRCLE:'CIR',HY:'HWY',HIGHWAY:'HWY',AL:'ALY',ALLEY:'ALY',RA:'RAMP',ML:'MALL',WK:'WALK',PT:'POINT',LP:'LOOP',RW:'ROW'};
const streetType=s=>{const w=String(s||'').toUpperCase().replace(/[^A-Z0-9 ]/g,' ').split(/\s+/).filter(Boolean);
  for(let i=w.length-1;i>=0;i--){if(w[i]==='ST'&&i<w.length-1)continue;if(TYPES.has(w[i]))return TYPE[w[i]]||w[i];}return '';};
const sameType=(a,b)=>!a||!b||a===b;
const metres=(a,b)=>Math.hypot((a.lat-b.lat)*110540,(a.lng-b.lng)*111320*Math.cos(a.lat*Math.PI/180));
function nearLine(p,line){for(let i=1;i<line.length;i++){const a=line[i-1],b=line[i],k=Math.cos(p.lat*Math.PI/180),dx=(b.lng-a.lng)*k,dy=b.lat-a.lat,len=dx*dx+dy*dy;
  const t=len?Math.max(0,Math.min(1,((p.lng-a.lng)*k*dx+(p.lat-a.lat)*dy)/len)):0;if(metres(p,{lat:a.lat+(b.lat-a.lat)*t,lng:a.lng+(b.lng-a.lng)*t})<=NEAR)return true;}return false;}
// GeoJSON features → [{name, line:[{lat,lng}], s,w,n,e}]
export function parseSegments(geojson){const out=[];for(const f of Array.isArray(geojson?.features)?geojson.features:[]){const g=f?.geometry,name=baseName(f?.properties?.rd20full),type=streetType(f?.properties?.rd20full);if(!g||!name)continue;
  const lines=g.type==='LineString'?[g.coordinates]:g.type==='MultiLineString'&&Array.isArray(g.coordinates)?g.coordinates:[];
  for(const c of lines){if(!Array.isArray(c))continue;const line=c.filter(p=>Number.isFinite(p?.[0])&&Number.isFinite(p?.[1])).map(([lng,lat])=>({lat,lng}));if(line.length<2)continue;
    const pad=.0003,lats=line.map(p=>p.lat),lngs=line.map(p=>p.lng);out.push({name,type,line,s:Math.min(...lats)-pad,n:Math.max(...lats)+pad,w:Math.min(...lngs)-pad,e:Math.max(...lngs)+pad});}}
  return out;}
// Splits each matching OSM street into runs, so only the stretches the City lists get sidewalk=no. Streets whose OSM
// tags already describe their sidewalks keep them. Returns a new element list; the input is not changed.
export function markMissingSidewalks(elements,segments){if(!segments?.length)return elements;
  const nodes=new Map();for(const n of elements)if(n.type==='node')nodes.set(n.id,{lat:n.lat,lng:n.lon});
  let marked=0;const out=[];
  for(const el of elements){const t=el.tags||{};
    if(el.type!=='way'||!ROADS.has(t.highway)||!t.name||['sidewalk','sidewalk:both','sidewalk:left','sidewalk:right'].some(k=>t[k])){out.push(el);continue;}
    const name=baseName(t.name),type=streetType(t.name),pts=el.nodes.map(id=>nodes.get(id));
    // The street's box, not just its nodes: a listed block can sit in the middle of one long node-to-node stretch.
    const own=pts.filter(Boolean),la=own.map(p=>p.lat),lo=own.map(p=>p.lng);if(!own.length){out.push(el);continue;}
    const lines=segments.filter(s=>s.name===name&&sameType(s.type,type)&&Math.max(...la)>=s.s&&Math.min(...la)<=s.n&&Math.max(...lo)>=s.w&&Math.min(...lo)<=s.e).map(s=>s.line);
    if(!lines.length){out.push(el);continue;}
    // A stretch between two nodes is missing its sidewalk when at least 40% of it (sampled every 10 m) lies along one of
    // the City's lines: a long OSM stretch can hold a short listed block.
    const missing=pts.slice(1).map((b,i)=>{const a=pts[i];if(!a||!b)return false;const n=Math.max(2,Math.ceil(metres(a,b)/10));let near=0;
      for(let k=0;k<=n;k++){const t=k/n,q={lat:a.lat+(b.lat-a.lat)*t,lng:a.lng+(b.lng-a.lng)*t};if(lines.some(l=>nearLine(q,l)))near++;}return near/(n+1)>=.4;});
    if(!missing.some(Boolean)){out.push(el);continue;}
    let start=0;for(let i=1;i<=missing.length;i++)if(i===missing.length||missing[i]!==missing[start]){
      out.push({...el,nodes:el.nodes.slice(start,i+1),tags:missing[start]?{...t,sidewalk:'no','sidewalk:source':'City of San Diego'}:t});if(missing[start])marked++;start=i;}}
  return marked?out:elements;}
export class MissingSidewalks{
  constructor(db,{url=MISSING_SIDEWALKS_URL,fetch:get=globalThis.fetch}={}){this.db=db;this.url=url;this.get=get;this.segments=null;this.loading=null;this.failedAt=0;
    db.exec('CREATE TABLE IF NOT EXISTS city_sidewalks (key TEXT PRIMARY KEY, body TEXT NOT NULL, fetched INTEGER NOT NULL)');}
  // The list as saved on this server, refreshed in the background once it is a month old. A failed refresh keeps the
  // saved copy; with no copy yet, routing simply goes ahead without it.
  async current(){let row=this.db.prepare("SELECT fetched FROM city_sidewalks WHERE key='missing'").get();
    // The saved list is parsed once; a damaged copy is treated as missing and downloaded again.
    if(!this.segments&&row)try{const segments=parseSegments(JSON.parse(this.db.prepare("SELECT body FROM city_sidewalks WHERE key='missing'").get().body));if(!segments.length)throw Error('empty');this.segments=segments;}
      catch{this.db.prepare("DELETE FROM city_sidewalks WHERE key='missing'").run();row=undefined;}
    // Never held up for a download: a map area fetched before the list arrives is routed without it.
    if((!row||Date.now()-row.fetched>MONTH)&&Date.now()-this.failedAt>3600000)this.loading??=this.refresh().finally(()=>{this.loading=null;});
    return this.segments||[];}
  async refresh(){try{const r=await this.get(this.url,{signal:AbortSignal.timeout(30000),headers:{'User-Agent':'RouteCrafter/0.2 personal hiking planner'}});if(!r.ok)throw Error(String(r.status));
      const body=await r.json(),segments=parseSegments(body);if(!segments.length)throw Error('empty');
      // The layer answers at most 2,000 features; a cut-off list must not be saved as the whole list.
      if(body.properties?.exceededTransferLimit||body.exceededTransferLimit)throw Error('truncated');
      // The list shrinks slowly as sidewalks are built; losing more than half of it at once means a damaged answer.
      // A smaller list given twice in a row is believed.
      if(this.segments?.length&&segments.length<this.segments.length*.5&&this.shrunk!==segments.length){this.shrunk=segments.length;throw Error(`only ${segments.length} of ${this.segments.length} segments (accepted if the next answer agrees)`);}
      this.shrunk=null;
      this.db.prepare("INSERT INTO city_sidewalks VALUES ('missing',?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body,fetched=excluded.fetched").run(JSON.stringify(body),Date.now());this.segments=segments;}
    catch(e){console.warn('City missing-sidewalk list not refreshed; keeping the saved copy:',e?.message);/* try again in an hour */this.failedAt=Date.now();const row=this.db.prepare("SELECT 1 FROM city_sidewalks WHERE key='missing'").get();if(row)this.db.prepare("UPDATE city_sidewalks SET fetched=? WHERE key='missing'").run(Date.now()-MONTH+3600000);}}
  async mark(elements,bounds){const segments=await this.current();
    const inside=bounds?segments.filter(s=>s.n>=bounds.south&&s.s<=bounds.north&&s.e>=bounds.west&&s.w<=bounds.east):segments;
    return markMissingSidewalks(elements,inside);}
}
