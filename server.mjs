import http,{ request as httpRequest, Agent as HttpAgent } from 'node:http';
import { readFileSync, mkdirSync, existsSync, writeFileSync, lstatSync, unlinkSync, chmodSync } from 'node:fs';
import {readFile,stat} from 'node:fs/promises';
import { gzip,brotliCompress,constants as zlibConstants } from 'node:zlib';
import { promisify } from 'node:util';
import { resolve, extname } from 'node:path';
import { randomBytes, timingSafeEqual, createHmac, createHash } from 'node:crypto';
import {createPaceCache} from './lib/personal-pace.mjs';
import {fillHikeTerrain} from './lib/hike-elevation.mjs';
import {trackDistance} from './public/geo.js';
import { DatabaseSync } from 'node:sqlite';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { validateDocument,validateMarkup,validCoordinate,distance,checkNewGaps } from './lib/geo.mjs';
import { proposalSections,sectionStatus,waypointSuggestions,waypointStatus,stretchKey,reverseLeg } from './public/route-merge.js';
import { Networks,routeWidening,nearestRoad } from './lib/network.mjs';
import { MissingSidewalks } from './lib/sidewalks.mjs';
import { DetectedSidewalks } from './lib/detected.mjs';
import {watchGridCache} from './lib/terrain-paths.mjs';
import {UsgsFlow} from './lib/usgs-flow.mjs';
import {waterIn,waterAlong,RidbWater,UsgsSprings,pickSources} from './lib/water-sources.mjs';
import { Terrain,watchGridBox,routeBoxes,LIDAR_MIN } from './lib/terrain.mjs';
import { crossings,passages } from './lib/crossings.mjs';
import { routeOnGraph,describeTrack } from './public/routing.js';
import { routingOf,composeName,destinationOf,pathLength,routeShape } from './public/route-edit.js';
import { Places } from './lib/places.mjs';
import { RidbPermits } from './lib/ridb-live.mjs';
import {createPoiInfo} from './lib/poi-info.mjs';
import { RecGov } from './lib/recgov.mjs';
import { Wilderness } from './lib/wilderness.mjs';
import { suggestPlaces } from './lib/search-suggest.mjs';
import {routeQuery,trailRoute} from './lib/trail-route.mjs';
import { permitCheck,permitFields } from './lib/permits.mjs';
import { PermitAvailability } from './lib/permit-availability.mjs';
import { preparePermitWatch,PermitWatcher } from './lib/permit-watch.mjs';
import { Apns } from './lib/push.mjs';
const permitAvailability=new PermitAvailability({enabled:process.env.PERMIT_AVAILABILITY==='on'});
import { TrailTiles } from './lib/trailtiles.mjs';
import { gapEnds,gpsBlips,pathAlong,choosePath,fillGap,recordedSegments } from './public/bridge.js';
import { prepareMapCache } from './lib/tilecache.mjs';
import { Imagery } from './lib/imagery.mjs';
import { seasonImagery } from './lib/season-imagery.mjs';
import { SnowTiles } from './lib/snow.mjs';
import { BasemapAssets, assetPath } from './lib/assets.mjs';
import { Shares } from './lib/shares.mjs';
import { Grants,RouteEdits,Proposals } from './lib/grants.mjs';
import { Live } from './lib/live.mjs';
import { LiveGroups } from './lib/live-group.mjs';
import { Devices } from './lib/devices.mjs';
import { GroupHikes,memberIdentity,setNames } from './lib/group-hikes.mjs';
import { People,PALETTE } from './lib/people.mjs';
import { withTracks,weighedCache } from './lib/tracks.mjs';
import { Water } from './lib/water.mjs';
import { Lakes, lakesQuery } from './lib/lakes.mjs';
import { trailheadEnd } from './lib/access.mjs';
import { normalize as normalizeName } from './public/search-suggest.js';
import { externalCache } from './lib/external.mjs';
import {createElevationWeather,weatherGrid,waypointWeather,packForecast} from './lib/elevation-weather.mjs';
import { nwsWeather,inNwsRegion } from './lib/weather.mjs';
import {GoogleAccounts,googleMembership} from './lib/google-accounts.mjs';
import {googleConfig,googleIdentity,googleRoutes,safeReturn} from './lib/google-auth.mjs';
import {appleVerifier,appSiteAssociation} from './lib/apple-auth.mjs';
import {ownerApi} from './lib/owner-api.mjs';
import {JoinAlerts} from './lib/join-alerts.mjs';
import {TestFlight} from './lib/testflight.mjs';
import { privacyPage } from './lib/privacy-page.mjs';
import { tailscaleIdentity,caddyIdentity,requestOriginAllowed,loopbackHostAllowed } from './lib/auth.mjs';

const root = import.meta.dirname;
const dataDir = resolve(process.env.DATA_DIR || resolve(root, '.data'));
mkdirSync(dataDir, {recursive:true, mode:0o700});
const tokenPath = resolve(dataDir,'access-token');
const authMode=process.env.AUTH_MODE||'tailscale',socketPath=process.env.SOCKET_PATH;
if(!['tailscale','token','development'].includes(authMode))throw Error('Unsupported AUTH_MODE.');
const publicOrigin=process.env.PUBLIC_ORIGIN,google=googleConfig(process.env,authMode);
const proxyPort=process.env.PROXY_PORT?Number(process.env.PROXY_PORT):null,proxySecret=process.env.PROXY_SECRET||'';
if(proxyPort&&(authMode!=='tailscale'||!Number.isInteger(proxyPort)||proxySecret.length<32))throw Error('PROXY_PORT needs Tailscale mode and a PROXY_SECRET of at least 32 characters.');
for(const o of publicOrigin?publicOrigin.split(',').map(s=>s.trim()):[])if(!['http:','https:'].includes(new URL(o).protocol)||new URL(o).origin!==o)throw Error('PUBLIC_ORIGIN must be an HTTP(S) origin without a path.');
const loginSet=value=>new Set((value||'').split(',').map(s=>s.trim().toLowerCase()).filter(Boolean));
const tailscaleLogins=loginSet(process.env.TAILSCALE_ALLOWED_LOGINS),googleEmails=loginSet(process.env.GOOGLE_ALLOWED_EMAILS);
const googleMembers=googleMembership(googleEmails,tailscaleLogins,process.env.GOOGLE_LINKS);
// Tailscale logins plus the logins members open; refreshed in place whenever the owner changes membership.
const allowedLogins=new Set(tailscaleLogins);
if(authMode==='tailscale'&&(!socketPath||!tailscaleLogins.size))throw Error('Tailscale authentication requires SOCKET_PATH and TAILSCALE_ALLOWED_LOGINS. See the README for Tailscale mode.');
if(authMode==='development'&&process.env.HOST&&!['127.0.0.1','::1'].includes(process.env.HOST))throw Error('Development mode must listen on loopback.');
let token='';
if(authMode==='token'){
  token=process.env.ACCESS_TOKEN;
  if(!token){
    token=randomBytes(32).toString('hex');
    try{writeFileSync(tokenPath,token,{flag:'wx',mode:0o600});}
    catch(e){if(e.code!=='EEXIST')throw e;token=readFileSync(tokenPath,'utf8').trim();}
  }
  if(token.length<24)throw Error('ACCESS_TOKEN must contain at least 24 characters.');
}
const db = new DatabaseSync(resolve(dataDir,'routes.sqlite'));
// Each person's library is private: documents and shares belong to a Tailscale login.
// OWNER_LOGIN owns everything stored before libraries were per-person.
const legacyOwner=(process.env.OWNER_LOGIN||(authMode==='tailscale'?[...tailscaleLogins][0]:authMode==='development'?'developer@localhost':'owner')||'').trim().toLowerCase();
if(authMode==='tailscale'&&!tailscaleLogins.has(legacyOwner))throw Error('OWNER_LOGIN must be one of TAILSCALE_ALLOWED_LOGINS so the existing library has someone who can open it.');
// Routes and recorded hikes: clients treat an acknowledged save as stored, so it must survive a power cut. Keep
// synchronous=FULL (the default, set here so it is never lowered by accident). A 2 s busy timeout lets a save wait
// for the nightly backup's reader instead of failing; the WAL file is trimmed back to 32 MiB; 16 MiB of page cache.
db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000; PRAGMA journal_size_limit=33554432; PRAGMA cache_size=-16384');
// Public-server members (Google and Apple accounts): google-members.txt plus the owner's changes in Settings › Members.
const googleAccounts=authMode==='tailscale'&&new GoogleAccounts(db,googleMembers,tailscaleLogins,legacyOwner);
function refreshMembers(){allowedLogins.clear();for(const l of tailscaleLogins)allowedLogins.add(l);for(const l of googleAccounts?googleAccounts.logins():[])allowedLogins.add(l);}
refreshMembers();
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS documents (owner TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, updated TEXT NOT NULL, PRIMARY KEY (owner,id))');
if(!db.prepare('PRAGMA table_info(documents)').all().some(c=>c.name==='owner')){
  // One-time migration from the single-user schema; keep a full copy first.
  const backup=resolve(dataDir,'routes.pre-multiuser-'+Date.now()+'.sqlite');
  try{db.exec(`ATTACH DATABASE '${backup.replaceAll("'","''")}' AS backup`);db.exec('CREATE TABLE backup.documents AS SELECT * FROM main.documents');if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='shares'").get())db.exec('CREATE TABLE backup.shares AS SELECT * FROM main.shares');db.exec('DETACH DATABASE backup');chmodSync(backup,0o600);}
  catch(e){try{db.exec('DETACH DATABASE backup');}catch{}try{unlinkSync(backup);}catch{}throw Error('Could not back up the library before migrating; nothing was changed. '+e.message);}
  db.exec('BEGIN');
  try{db.exec('CREATE TABLE documents_v2 (owner TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, updated TEXT NOT NULL, PRIMARY KEY (owner,id))');db.prepare('INSERT INTO documents_v2 SELECT ?,id,kind,body,updated FROM documents').run(legacyOwner);const moved=db.prepare('SELECT count(*) AS n FROM documents_v2').get().n;db.exec('DROP TABLE documents; ALTER TABLE documents_v2 RENAME TO documents; COMMIT');console.log(`Migrated ${moved} items to ${legacyOwner}. To reassign later: UPDATE documents SET owner='<login>' WHERE owner='${legacyOwner}'`);}
  catch(e){db.exec('ROLLBACK');throw e;}
}
// Preserve sync revisions and creation IDs. A malformed legacy document stays available for repair.
if(db.prepare('PRAGMA user_version').get().user_version<2){
  db.exec('BEGIN IMMEDIATE');
  try{
    const update=db.prepare('UPDATE documents SET body=? WHERE owner=? AND id=?');
    for(const row of db.prepare("SELECT owner,id,body FROM documents WHERE kind='activities' ORDER BY rowid").iterate()){
      let hike;
      try{
        hike=JSON.parse(row.body);
        if(!Array.isArray(hike.points)||!hike.points.every(p=>p&&Number.isFinite(p.lat)&&Math.abs(p.lat)<=90&&Number.isFinite(p.lng)&&Math.abs(p.lng)<=180))throw Error('invalid track');
        hike.elevationSource??='terrain';
        if(hike.points.length>=2)hike.distance=trackDistance(hike.points,hike.pauses);
      }catch{console.warn('Skipped unreadable activity during metrics upgrade:',row.id);continue;}
      update.run(JSON.stringify(hike),row.owner,row.id);
    }
    db.exec('PRAGMA user_version=2; COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
}
// Cover the id + updated library revision query without touching geometry in the documents table.
db.exec('CREATE INDEX IF NOT EXISTS documents_library ON documents (owner,kind,updated,id); DROP INDEX IF EXISTS documents_owner_kind');
// Keep the first version even after deletion so a lost create acknowledgement can be retried safely.
db.exec(`CREATE TABLE IF NOT EXISTS document_creates (owner TEXT NOT NULL, id TEXT NOT NULL, operation TEXT NOT NULL, updated TEXT, PRIMARY KEY(owner,id));
  CREATE TRIGGER IF NOT EXISTS forget_create_version AFTER DELETE ON documents BEGIN
    UPDATE document_creates SET updated=NULL WHERE owner=old.owner AND id=old.id;
  END`);
// Private permit notes never enter document bodies (which are returned by shares, grants and exports).
db.exec(`CREATE TABLE IF NOT EXISTS permit_notes(owner TEXT NOT NULL,route TEXT NOT NULL,permit TEXT NOT NULL,status TEXT NOT NULL,confirmation TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(owner,route,permit));
  CREATE TRIGGER IF NOT EXISTS delete_permit_notes AFTER DELETE ON documents WHEN old.kind='routes' BEGIN
    DELETE FROM permit_notes WHERE owner=old.owner AND route=old.id;
  END`);
// Folder lookups (rename, folder shares and grants) would otherwise read every hike's whole body: 1.4 s at 200 hikes on a Raspberry Pi 5.
db.exec("CREATE INDEX IF NOT EXISTS documents_folder ON documents (owner,json_extract(body,'$.folder')) WHERE json_valid(body)");
// Map caches (elevation, aerial imagery, label fonts and icons) live in their own file, so the library database (and
// its backups) holds only your routes, tracks and markups. Tables from before the split are dropped.
// Full permit dates on saved routes, watched for an opening; a push to the owner's phones when one opens (needs APNS_*).
preparePermitWatch(db);
const permitWatcher=new PermitWatcher({db,availability:permitAvailability,apns:Apns.fromEnv(),isMember:login=>authMode!=='tailscale'||allowedLogins.has(login)});
if(!process.env.NODE_TEST_CONTEXT)permitWatcher.start();
// Event-loop lag: one line a minute, only when the p99 delay passed 100 ms (the p99 and max, nothing else).
if(!process.env.NODE_TEST_CONTEXT){const lag=monitorEventLoopDelay({resolution:20});lag.enable();
  setInterval(()=>{const p99=lag.percentile(99)/1e6;if(p99>100)console.warn(`Event loop delay: p99 ${Math.round(p99)} ms, max ${Math.round(lag.max/1e6)} ms`);lag.reset();},60000).unref();}
const cacheDb=new DatabaseSync(resolve(dataDir,'map-cache.sqlite'));prepareMapCache(cacheDb,dataDir);
for(const t of ['naip_tiles','basemap_assets','terrain_tiles'])db.exec(`DROP TABLE IF EXISTS ${t}`);
const places=new Places(cacheDb);
// The map's one trail layer (cluster/trails/display.py), cut into vector tiles; see lib/trailtiles.mjs.
const trailTiles=new TrailTiles(cacheDb,{trails:(process.env.TRAILS_URL||'').trim()});
// Recreation.gov trailheads (the RIDB export directory, mounted read-only at /ridb; see cluster/ridb/README.md).
const waterData={ridb:new RidbWater(process.env.RIDB_WATER||'/ridb/water.geojson'),
  springs:new UsgsSprings(process.env.USGS_SPRINGS||'/ridb/springs.geojson'),flow:new UsgsFlow()};
const recgov=new RecGov(process.env.RIDB_TRAILS||'/ridb/trails.geojson'),wilderness=new Wilderness(process.env.WILDERNESS_FILE||'/ridb/wilderness.geojson');
// Read once at startup, not inside the first permit check (it is large and read synchronously).
setTimeout(()=>wilderness.load(),2000).unref();
const loadWaterFiles=()=>{waterData.ridb.load();waterData.springs.load();};
setTimeout(loadWaterFiles,2000).unref();
setInterval(loadWaterFiles,60000).unref();
setInterval(()=>{try{trailTiles.sweep();}catch{console.warn('Map cache maintenance deferred.');}},3600000).unref();
const permits=new RidbPermits(process.env.RIDB_DIR||'/ridb',cacheDb,{key:process.env.RIDB_API_KEY});
const poiInfo=createPoiInfo({permits,recgov,wilderness});
const sidewalks=process.env.OSM_FIXTURE?null:new MissingSidewalks(cacheDb);// downloaded when the first route is calculated, then monthly
const detected=process.env.OSM_FIXTURE?null:new DetectedSidewalks(resolve(dataDir,'detected-sidewalks.geojson'));
const networks=new Networks(cacheDb,{trails:(process.env.TRAILS_URL||"").trim(),sidewalks,detected}),terrainPods=(process.env.LIDAR_URLS||'').split(',').map(u=>u.trim()).filter(u=>/^http:\/\/[0-9a-z.-]+:\d+$/i.test(u)),
  // Four tiles at a time per lidar pod (each has four cores), a deep queue served newest first, and finished tiles kept in memory.
  terrain=new Terrain(cacheDb,{dir:dataDir,lidar:terrainPods,slots:Math.max(6,terrainPods.length*10),queue:400,ram:Math.max(0,Number(process.env.TERRAIN_RAM_MB||1024)||0)*2**20,budget:Math.max(1,Number(process.env.TERRAIN_CACHE_GB??16)||16)*2**30}),shares=new Shares(db,legacyOwner),grants=new Grants(db),routeEdits=new RouteEdits(db),proposals=new Proposals(db),devices=new Devices(db),people=new People(db,(()=>{try{return JSON.parse(Buffer.from(process.env.MEMBER_NAMES_B64||'','base64').toString()||'{}');}catch{return {};}})());setNames(login=>people.name(login));
// Walking-network areas (several megabytes each) belong in the map cache, not the library: there they were committed
// under FULL sync and copied into every library backup. Copied once in one transaction; the library's table is dropped
// only after every row is confirmed in the cache. On any error both stay as they were (the cache refills by itself).
if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='networks'").get()){
  let attached=false,copied=false;
  try{cacheDb.exec(`ATTACH DATABASE '${resolve(dataDir,'routes.sqlite').replaceAll("'","''")}' AS library`);attached=true;cacheDb.exec('BEGIN IMMEDIATE');
    try{cacheDb.exec('INSERT INTO main.networks (key,body,fetched) SELECT key,body,fetched FROM library.networks WHERE true ON CONFLICT(key) DO UPDATE SET body=excluded.body,fetched=excluded.fetched WHERE excluded.fetched>networks.fetched');
      const n=cacheDb.prepare('SELECT (SELECT count(*) FROM library.networks) AS old,(SELECT count(*) FROM main.networks WHERE key IN (SELECT key FROM library.networks)) AS moved').get();
      if(n.old!==n.moved)throw Error(`${n.moved} of ${n.old} areas copied`);cacheDb.exec('COMMIT');copied=true;}
    catch(e){cacheDb.exec('ROLLBACK');throw e;}
    cacheDb.exec('DETACH DATABASE library');attached=false;
    // The copy went through the cache's write-ahead log: fold it in and give that space back now.
    try{cacheDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');}catch{}
    db.exec('DROP TABLE networks');}
  catch(e){if(attached)try{cacheDb.exec('DETACH DATABASE library');}catch{}console.warn(`Map areas left in the library file${copied?' (copied to the map cache)':''}:`,e.message);}
}
const editHistory=(owner,id)=>routeEdits.list(owner,id).map(e=>({...e,editorName:people.name(e.editor)}));
// Who drew each leg of a route, decided here and never taken from the client: a leg identical (same mode and line) to
// one already stored keeps that leg's author; a new or changed leg is the saver's. Colors each part when planning together.
const legKey=l=>JSON.stringify([l.mode,l.points.map(p=>[p.lat,p.lng])]);
// Counted and either way round: each stored route leg vouches for one copy (its drawer, and whether it was joined in
// from a line); a leg new to the route that a line leaving in this save held is joined in, its drawer's; anything else is
// a suggestion's author's (accepted) or the saver's. A route leg that merely matches a deleted line's is not joined in.
const routeKey=l=>{const a=legKey(l),b=legKey(reverseLeg(l));return a<b?a:b;};
function stampAuthors(next,stored,editor,suggested=[]){
  if(!next.routing)return next;
  const put=(m,k,v)=>{if(!m.has(k))m.set(k,[]);m.get(k).push(v);},route=new Map(),fromLine=new Map(),offered=new Map();
  for(const l of stored?.routing?.legs||[])put(route,routeKey(l),{by:l.by,joined:!!l.joined});
  const still=new Set((next.lines||[]).map(l=>l?.id));
  for(const line of stored?.lines||[])if(!still.has(line.id))for(const l of line.routing.legs)put(fromLine,routeKey(l),{by:l.by||line.by,joined:true});
  // A leg accepted from someone's suggestion is theirs: only legs their suggestion added (not the route's own it carried).
  for(const p of suggested){const had=new Set((p.base?.routing?.legs||[]).map(legKey));for(const l of p.routing?.legs||[])if(!had.has(legKey(l))&&!offered.has(routeKey(l)))offered.set(routeKey(l),p.author);}
  next.routing.legs=next.routing.legs.map(({by:_,joined:_j,...l})=>{const k=routeKey(l),src=route.get(k)?.shift()??fromLine.get(k)?.shift(),by=src?src.by:offered.get(k)??editor;
    return {...l,...(by?{by}:{}),...(src?.joined?{joined:true}:{})};});
  return next;
}
// A save that carries no legs but the same path (an older client renaming the route) keeps the stored editable legs.
function keepRouting(value,stored){
  // Checked again with them, as any save is: the stored path follows the legs (and an out & back the way back).
  // A save without the out & back flag keeps the stored one: dropping it would cut off the way back.
  if(stored?.routing&&!value.routing&&JSON.stringify(value.points)===JSON.stringify(stored.points))Object.assign(value,validateDocument({...value,routing:structuredClone(stored.routing),outAndBack:value.outAndBack===true||stored.outAndBack===true},false));
  return value;
}
// Each person's own line in a route planned together is theirs alone: a save may start a line (it becomes the saver's),
// change or remove the saver's own lines, and the route's owner may remove anyone's; every other line must arrive
// exactly as stored. Who drew a line (and each of its legs) is recorded here, never taken from the client.
// Lines are shared once joined: a line holds stretches (legs) by several people. Each stored stretch credits whoever
// drew it to one copy (whichever way it runs): its own line's first, then one from a line that left in this save;
// anything else (new, changed, another copy, or a copy of the route's) is the saver's.
// Only its drawer may change or take away a stretch:
// - a line that stays keeps everyone else's stretches, exactly as stored;
// - a line that leaves (joined into the route, or attached to another line) may only be taken away by someone who drew
//   a stretch of it, and everyone else's stretches must still be there (in the route or another line);
// - the route's owner may remove a whole line.
// Anyone may add stretches to any line. A line's own `by` is whoever started it (a new line: the saver if they drew
// any of it, otherwise whoever drew its first stretch).
function stampLines(next,stored,editor,isOwner){
  const old=stored?.lines||[],nextIds=new Set((next.lines||[]).map(l=>l.id)),pool=new Map();
  const put=(g,by,line)=>{const k=stretchKey(g);if(!pool.has(k))pool.set(k,[]);pool.get(k).push({by,line});};
  for(const l of old)for(const g of l.routing.legs)put(g,g.by||l.by,l.id);
  // A stretch joined into the route that leaves it in this save (moved back into a line) is still its drawer's there.
  {const now=new Map();for(const g of next.routing?.legs||[]){const k=stretchKey(g);now.set(k,(now.get(k)||0)+1);}
    for(const g of stored?.routing?.legs||[])if(g.joined&&g.by){const k=stretchKey(g),n=now.get(k)||0;if(n)now.set(k,n-1);else put(g,g.by,null);}}
  const claim=(g,id)=>{const list=pool.get(stretchKey(g));if(!list)return editor;
    let i=list.findIndex(x=>x.line===id);if(i<0)i=list.findIndex(x=>!nextIds.has(x.line));
    return i<0?editor:list.splice(i,1)[0].by||editor;};
  const before=new Map(old.map(l=>[l.id,l]));
  next.lines=(next.lines||[]).map(l=>{const legs=l.routing.legs.map(({by:_,...g})=>({...g,by:claim(g,l.id)}));
    const by=before.get(l.id)?.by??(legs.some(g=>g.by===editor)||!legs.length?editor:legs[0].by);
    return {id:l.id,by,routing:{anchors:l.routing.anchors,legs}};});
  const refuse=by=>Object.assign(Error(`Only ${people.name(by)} can change the stretches ${people.name(by)} drew.`),{status:403});
  // Counted, not just looked up: a line that runs out and back along one trail holds the same stretch twice, and each
  // must still be there (one copy never stands in for two).
  const count=legs=>{const m=new Map();for(const g of legs){const k=stretchKey(g);m.set(k,(m.get(k)||0)+1);}return m;};
  const take=(m,k)=>{const n=m.get(k)||0;if(n)m.set(k,n-1);return n>0;};
  // What a leaving line's stretches may be found in: other lines, or the route, counting only what is new to the route
  // (a copy already there before stands in for nothing).
  const elsewhere=count(next.lines.flatMap(l=>l.routing.legs)),stillRoute=count(stored?.routing?.legs||[]);
  for(const g of next.routing?.legs||[]){const k=stretchKey(g);if(!take(stillRoute,k))elsewhere.set(k,(elsewhere.get(k)||0)+1);}
  const othersOf=o=>o.routing.legs.filter(g=>(g.by||o.by)!==editor),at=p=>p.lat+','+p.lng;
  // A line nobody has drawn a stretch of yet (just started: no point, or its first) is its starter's: it stays, and
  // its point stays where they put it. Anyone may draw on from it; only they, or the route's owner, take it away.
  const startOnly=o=>!o.routing.legs.length&&o.by&&o.by!==editor;
  const refuseStart=by=>Object.assign(Error(`Only ${people.name(by)} can move or remove the line ${people.name(by)} started.`),{status:403});
  // Lines that stay are matched first, so a stretch kept in its own line is never counted again for a line that left.
  for(const o of old){const kept=next.lines.find(l=>l.id===o.id);if(!kept)continue;
    const here=count(kept.routing.legs);for(const g of o.routing.legs){const k=stretchKey(g),by=g.by||o.by;if(take(here,k))take(elsewhere,k);else if(by!==editor)throw refuse(by);}
    if(startOnly(o)){const have=new Set(kept.routing.anchors.map(at));if(o.routing.anchors.some(p=>!have.has(at(p))))throw refuseStart(o.by);}}
  for(const o of old){if(isOwner||next.lines.some(l=>l.id===o.id))continue;const others=othersOf(o);
    if(startOnly(o))throw refuseStart(o.by);
    if(others.length&&!o.routing.legs.some(g=>(g.by||o.by)===editor))throw refuse(others[0].by||o.by);
    for(const g of others)if(!take(elsewhere,stretchKey(g)))throw refuse(g.by||o.by);}
  // Stretches joined into the route from a line stay their drawer's there too (2026-11-20): only they, or the
  // route's owner, change or take one away. It may move back into a line, but not vanish or change.
  if(!isOwner){const now=count([...(next.routing?.legs||[]),...next.lines.flatMap(l=>l.routing.legs)]);
    for(const g of stored?.routing?.legs||[])if(g.joined&&g.by&&g.by!==editor&&!take(now,stretchKey(g)))throw refuse(g.by);}
  if(!next.lines.length)delete next.lines;
  return next;
}
// Live editing: one room per route (its owner's library and id), shared by the owner's and the editors' streams.
// A person's own notifications share the same streams, in a room of their own (a route room always has an id after a
// newline, so the two never meet).
const userRoom=login=>'user\n\n'+login;
const sharedName=(owner,scope)=>scope.folder!==undefined?scope.folder:JSON.parse(db.prepare('SELECT body FROM documents WHERE owner=? AND kind=? AND id=?').get(owner,scope.kind,scope.id)?.body||'{}').name||'an item';
const live=new Live(),roomOf=(owner,id)=>owner+'\n'+id,clientOf=v=>typeof v==='string'&&/^[a-zA-Z0-9_-]{8,64}$/.test(v)?v:null;
// After a save: everyone with the route open hears of the new version. `client` lets the saver ignore its own echo;
// `overrode` names the person whose change to the same spot this save replaced, so they are told.
function announce(owner,id,payload,editor,updatedAt){
  const over=typeof payload?.overrode==='string'?payload.overrode.toLowerCase():null;
  live.broadcast(roomOf(owner,id),'version',{updatedAt,editedBy:editor,editedByName:people.name(editor),client:clientOf(payload?.clientId),
    // Only someone who can edit this route (its owner or a current editor) can be named as the one whose change was replaced.
    ...(over&&over!==editor&&(over===owner||grants.canEdit(owner,id,over))?{overrode:over,overrodeCount:Number.isInteger(payload.overrodeCount)&&payload.overrodeCount>0?Math.min(payload.overrodeCount,500):1}:{})});
}
// How many changes in a suggestion are still to decide (not accepted, not declined), against the route as stored.
function openCount(p,stored){try{return countOpen(p,stored);}catch{return 1;}}
function countOpen(p,stored){if(!p.base?.routing||!p.routing||!stored)return 0;const now=stored.routing||routingOf(stored);let n=0;
  for(const sec of proposalSections(p.base.routing,p.routing))if(!p.declined.includes(sec.key)&&sectionStatus(p.base.routing,now,p.routing,sec).status!=='accepted')n++;
  for(const w of waypointSuggestions(p.base.checkpoints,p.checkpoints))if(!p.declined.includes(w.key)&&waypointStatus(stored.checkpoints||[],w)!=='accepted')n++;
  return n;}
// Something to look at on your routes changed (a suggestion came, went or was decided): every tab of yours hears of it.
const nudge=owner=>live.broadcast(userRoom(owner),'activity',{});
// A suggestion from someone who may only suggest: POST sends their version of the route (routing and waypoints) against
// the version they opened (409 with the current one when it moved on, to be merged first), DELETE withdraws it. An
// empty suggestion (nothing different) is removed. Everyone with the route open hears of it.
async function proposalRoute(req,res,g,login,row,shared,still){
  if(g.level!=='suggest')return json(res,403,{error:'You can change this route directly.'});
  const room=roomOf(g.owner,g.id),tell=()=>{live.broadcast(room,'proposal',{author:login,authorName:people.name(login),by:login},g.owner);nudge(g.owner);};
  if(req.method==='DELETE'){proposals.remove(g.owner,g.id,login);tell();return json(res,200,{ok:true});}
  if(req.method!=='POST')return json(res,405,{error:'Use POST or DELETE.'});
  const v=await body(req);
  // Reading the body waited: a revoke or a change of level that arrived meanwhile wins.
  if(!still())return json(res,404,{error:'This route is no longer shared with you.'});
  const existing=row(),stored=JSON.parse(existing.body);
  if(typeof v?.baseUpdatedAt!=='string')throw Error('Open the latest version of this route first.');
  if(v.baseUpdatedAt!==existing.updated)return json(res,409,{error:`${people.name(stored.editedBy||g.owner)} changed this route since you opened it.`,conflict:true,current:shared(stored)});
  if(!v?.routing||typeof v.routing!=='object')throw Error('A suggestion needs the route points and legs.');
  const {updatedAt:_u,editedBy:_e,id:_i,distance:_d,...rest}=stored;
  const mine=validateDocument({...rest,routing:v.routing,checkpoints:v.checkpoints},false),base=validateDocument({...rest,routing:rest.routing||routingOf(rest)},false);
  // A blank route's routing is stored as none: compared and kept as empty, so a suggestion on it still reaches the owner.
  const EMPTY={anchors:[],legs:[]};mine.routing||=EMPTY;base.routing||=EMPTY;checkNewGaps(mine,stored);
  const same=JSON.stringify([mine.routing,mine.checkpoints])===JSON.stringify([base.routing,base.checkpoints]);
  if(same)proposals.remove(g.owner,g.id,login);
  else proposals.put(g.owner,g.id,login,{updatedAt:existing.updated,routing:base.routing,checkpoints:base.checkpoints},{routing:mine.routing,checkpoints:mine.checkpoints},new Date().toISOString());
  tell();return json(res,200,{ok:true,proposal:same?null:proposals.get(g.owner,g.id,login)});
}
// GET …/live opens the stream; POST …/presence says which point this editor last touched (or null).
async function liveRoute(req,res,url,room,login,check,version){
  if(url.pathname.endsWith('/live')){if(req.method!=='GET')return json(res,405,{error:'Use GET.'});const client=clientOf(url.searchParams.get('client'));if(!client)throw Error('Invalid live client.');
    live.join(room,req,res,{login,name:people.name(login),color:people.color(login),client,check,hello:{updatedAt:version()}});return;}
  if(req.method!=='POST')return json(res,405,{error:'Use POST.'});
  const v=await body(req),client=clientOf(v?.client),focus=v?.focus===null?null:validCoordinate(v?.focus)?{lat:v.focus.lat,lng:v.focus.lng}:undefined;
  if(!client||focus===undefined)throw Error('Invalid presence.');
  if(!check())return json(res,404,{error:'Not found.'});
  return json(res,200,{ok:live.focus(room,client,login,focus)});
}
// Live group hikes (lib/live-group.mjs has the API contract): a lead and up to 30 server members, positions and opted-in
// vitals relayed in memory only to that group. Everyone in a group must still be a server member; people removed from
// the server leave their groups at startup. Bodies are read first, then each change is checked and made at once.
const liveGroups=new LiveGroups(db,{isMember:l=>authMode==='tailscale'?allowedLogins.has(l):l===legacyOwner,name:l=>people.name(l),color:l=>people.color(l)});
liveGroups.prune();
async function liveGroupRoute(req,res,url,login,[,id,action,arg]){
  const m=req.method,is=(method,a)=>m===method&&action===a,G=liveGroups;
  if(id===undefined){if(m!=='POST')return json(res,405,{error:'Use POST.'});const v=await body(req,4096);return json(res,200,G.create(login,v));}
  if(id==='mine')return action||m!=='GET'?json(res,405,{error:'Use GET.'}):json(res,200,G.mine(login));
  if(id==='join'){if(action||m!=='POST')return json(res,405,{error:'Use POST.'});const v=await body(req,4096);return json(res,200,G.joinByToken(login,v?.token));}
  if(arg!==undefined&&!['invites','join-tokens','members'].includes(action))return json(res,404,{error:'Not found.'});
  if(action==='live'){if(m!=='GET')return json(res,405,{error:'Use GET.'});const client=clientOf(url.searchParams.get('client'));if(!client)throw Error('Invalid live client.');G.stream(login,id,req,res,client);return;}
  if(action===undefined&&m==='GET')return json(res,200,G.get(login,id));
  if(is('POST','invites')&&arg===undefined){const v=await body(req,4096);return json(res,200,G.invite(login,id,v?.login));}
  if(is('DELETE','invites')&&arg!==undefined){let who;try{who=decodeURIComponent(arg);}catch{throw Error('Invalid login.');}return json(res,200,G.uninvite(login,id,who));}
  if(is('DELETE','members')&&arg!==undefined){let who;try{who=decodeURIComponent(arg);}catch{throw Error('Invalid login.');}return json(res,200,G.remove(login,id,who));}
  if(is('POST','accept'))return json(res,200,G.accept(login,id));
  if(is('POST','decline'))return json(res,200,G.decline(login,id));
  if(is('POST','join-tokens')&&arg===undefined)return json(res,200,G.createToken(login,id));
  if(is('DELETE','join-tokens')&&arg!==undefined)return json(res,200,G.revokeToken(login,id,arg));
  if(is('PUT','control')){const v=await body(req,4096);return json(res,200,G.setControl(login,id,v?.control));}
  if(is('POST','command')){const v=await body(req,4096);return json(res,200,G.command(login,id,v,req.googleEmail));}
  if(is('POST','position')){const v=await body(req,2048);return json(res,200,G.position(login,id,v,req.googleEmail));}
  if(is('PUT','vitals')){const v=await body(req,4096);return json(res,200,G.setVitals(login,id,v?.share));}
  if(is('POST','leave'))return json(res,200,G.leave(login,id));
  if(is('POST','end'))return json(res,200,G.end(login,id));
  if(is('POST','lead')){const v=await body(req,4096);return json(res,200,G.transfer(login,id,v?.login));}
  return json(res,405,{error:'Method not allowed.'});
}
// Map tiles fetched from providers stay on this server (map-cache.sqlite), refreshed monthly: up to 4 GB of the global
// elevation model and 20 GB of NAIP imagery, always leaving 30 GB of the disk free (lib/tilecache.mjs).
// And up to 4 GB of dated Sentinel-2 imagery for the Recent and Hike Season views (lib/season-imagery.mjs).
const imagery=new Imagery(cacheDb,{dir:dataDir}),season=seasonImagery(cacheDb,{dir:dataDir}),snow=new SnowTiles(cacheDb,{dir:dataDir}),basemapAssets=new BasemapAssets(cacheDb);
const groupHikes=new GroupHikes(db,authMode==='tailscale'?grants:null);
// Vector basemap tiles (cluster/basemap): a ClusterIP address on the server, set by the deploy script.
const basemapURL=/^http:\/\/[0-9a-z.-]+:\d+$/i.test((process.env.BASEMAP_URL||'').trim())?new URL(process.env.BASEMAP_URL.trim()):null,basemapAgent=new HttpAgent({keepAlive:true,maxSockets:12});
// Open water for the editor's straight legs (lib/water.mjs), read from the same basemap tiles.
const water=basemapURL?new Water((z,x,y)=>basemapTile(z,x,y)):null;
// Named lakes for search (lib/lakes.mjs), from the same basemap tiles' label points.
const lakes=basemapURL?new Lakes((z,x,y)=>basemapTile(z,x,y)):null;
// Recent Watch terrain grids (by box), made one at a time.
const watchGrid=watchGridCache(terrain,networks);
// Tiles pass through still gzip-compressed, exactly as the cluster stores them.
// `signal`: the map moved on (the browser dropped the request), so a tile still queued for a socket is never fetched.
function basemapTile(z,x,y,signal){return new Promise((resolve,reject)=>{const req=httpRequest({host:basemapURL.hostname,port:basemapURL.port,path:`/us/${z}/${x}/${y}.mvt`,agent:basemapAgent,timeout:15000,signal},r=>{const chunks=[];r.on('data',c=>chunks.push(c));r.on('end',()=>resolve({status:r.statusCode,body:Buffer.concat(chunks),encoding:r.headers['content-encoding']}));r.on('error',reject);});
  req.on('timeout',()=>req.destroy(Error('Basemap tiles timed out.')));req.on('error',reject);req.end();});}
// Mapbox public token (pk.*) for the optional Mapbox satellite basemap. Kept on the server (auth.env), never in the
// repository, and given only to signed-in browsers.
const mapboxToken=/^pk\.[A-Za-z0-9._-]{20,300}$/.test(process.env.MAPBOX_TOKEN||'')?process.env.MAPBOX_TOKEN:null;
if(authMode==='tailscale'){grants.prune(allowedLogins);shares.prune(allowedLogins);}
const external=externalCache();
// Suggestions while typing have their own cache, so a burst of prefixes never pushes weather and fire data out.
const suggestExternal=externalCache();
// Trail names from the trail service on the cluster (its address stays on this server). A 404 is an older service
// without /names: no trail results, until it is deployed.
const trailNames=async(q,center)=>{if(!trailTiles.trails)return [];const u=new URL('/names',trailTiles.trails);
  u.search=new URLSearchParams({q,limit:'8',...(center?{lat:center.lat.toFixed(3),lng:center.lng.toFixed(3)}:{})});
  const r=await fetch(u,{redirect:'error',signal:AbortSignal.timeout(2500)});if(r.status===404){await r.body?.cancel();return [];}
  if(!r.ok){await r.body?.cancel();throw Error('Trail names unavailable.');}return (await r.json())?.results;};
// A searched trail's lines and ends, read from the trail service in tiles of its extent (lib/trail-route.mjs).
const trailRoutes=new Map();
const trailRouteFor=async params=>{const q=routeQuery(params);if(!trailTiles.trails)return {lines:[],ends:[]};
  const key=JSON.stringify([q.name.toLowerCase(),q.s,q.w,q.n,q.e]),hit=trailRoutes.get(key);if(hit&&hit.at>Date.now()-3600000)return hit.value;
  const collections=await Promise.all(q.tiles.map(async t=>{const u=new URL('/trails',trailTiles.trails);
    u.search=new URLSearchParams(Object.fromEntries(Object.entries(t).map(([k,v])=>[k,v.toFixed(5)])));
    const r=await fetch(u,{redirect:'error',signal:AbortSignal.timeout(6000)});
    if(!r.ok){await r.body?.cancel();throw Object.assign(Error('Trail lines are unavailable right now.'),{status:502});}return r.json();}));
  const value=trailRoute(collections,q.name);
  // The trailhead first: the end a car can reach (lib/access.mjs). The path (Edit a copy) then starts there too.
  if(basemapURL&&value.ends.length===2&&await trailheadEnd((z,x,y)=>basemapTile(z,x,y),value.ends,q.name)===1){
    value.ends.reverse();if(value.path){const n=value.path.length;value.path.reverse();value.gaps=value.gaps.map(i=>n-i).sort((a,b)=>a-b);}}
  trailRoutes.set(key,{at:Date.now(),value});
  if(trailRoutes.size>64)trailRoutes.delete(trailRoutes.keys().next().value);return value;};
const geocodeSuggest=q=>{const u=new URL('https://geocoding-api.open-meteo.com/v1/search');u.search=new URLSearchParams({name:q,count:'10',language:'en',format:'json'});
  return suggestExternal(u,86400000,v=>(Array.isArray(v?.results)?v.results:[]).slice(0,10).map(r=>({name:r.name,latitude:r.latitude,longitude:r.longitude,feature_code:r.feature_code,admin1:r.admin1,country_code:r.country_code})));};
const getElevationWeather=createElevationWeather({db:cacheDb,external,sample:p=>terrain.sample(p)});
// The lidar pods' overnight want-list: the surroundings of every saved route (bounding boxes only: nothing else about
// a route leaves this server) and the named regions in lib/lidar-regions.json. Sent at startup and a minute after a save.
// A pod that missed it (restarting) is sent the latest list again every 10 minutes until it answers.
// (A pending 10-minute retry gives way to a sooner send.)
let wantTimer=null,wantDue=0,wantAll=false;const wantRetry=new Set();
function wantSoon(delay=60000,pods=null){if(!terrain.lidar.length)return;if(pods)for(const i of pods)wantRetry.add(i);else wantAll=true;const due=Date.now()+delay;if(wantTimer){if(due>=wantDue)return;clearTimeout(wantTimer);}wantDue=due;wantTimer=setTimeout(()=>{wantTimer=null;
  const to=wantAll?undefined:[...wantRetry];wantAll=false;wantRetry.clear();
  try{const routes=[];for(const row of db.prepare("SELECT body FROM documents WHERE kind='routes'").iterate()){try{routes.push({points:JSON.parse(row.body).points});}catch{}}
    let regions=[];try{regions=JSON.parse(readFileSync(resolve(root,'lib/lidar-regions.json'),'utf8')).regions.map(r=>r.box);}catch{}
    terrain.want([...routeBoxes(routes),...regions],to).then(missed=>{if(missed.length){console.warn(`Lidar want-list not taken by pod ${missed.join(', ')}; sending again in 10 minutes.`);wantSoon(600000,missed);}},()=>{});}catch(e){console.warn('Lidar want-list not sent:',e.message);}},delay).unref();}
wantSoon(20000);
const attempts = new Map();
function signInBlocked(ip){
  const limit=attempts.get(ip);
  return limit && limit.until>Date.now() && limit.count>=10;
}
function recordFailedAttempt(ip){
  const now=Date.now(),limit=attempts.get(ip);
  if(limit && limit.until>now){limit.count++;return;}
  if(attempts.size>1000)for(const [address,entry] of attempts)if(entry.until<=now)attempts.delete(address);
  attempts.set(ip,{until:now+900000,count:1});
}
const tooManyAttempts=res=>json(res,429,{error:'Too many attempts. Try in 15 minutes.'});
const equal = (a,b) => { const x=Buffer.from(a), y=Buffer.from(b); return x.length === y.length && timingSafeEqual(x,y); };
// Route libraries, map networks and the shell compress about 9:1, which matters on a weak phone signal. gzip runs on the libuv pool.
const brotli=promisify(brotliCompress),gz=promisify(gzip),compressible=/^(text\/|application\/(json|manifest\+json)|image\/svg)/;
function encodingQuality(req,name){
  for(const item of (req.headers['accept-encoding']||'').toLowerCase().split(',')){
    const [encoding,params]=item.trim().split(';');if(encoding!==name)continue;
    return params?Number(params.trim().replace(/^q=/,'')):1;
  }
  return 0;
}
const acceptsGzip=req=>encodingQuality(req,'gzip')>0;
// `raw` is an already-serialized JSON body (stored documents are sent as stored, not parsed and re-stringified).
// These GETs contain only provider map data. Coordinates are stable URLs, but surveys and extracts change.
function mapTile(req,res,status,bytes,cacheControl,headers={}){
  const etag='"'+status+(headers['X-Terrain-Stopgap']?'-temp-':'-')+createHash('sha256').update(bytes??'').digest('base64url')+'"';
  const cached=status<300&&req.headers['if-none-match']?.split(',').some(tag=>['*',etag].includes(tag.trim().replace(/^W\//,'')));
  res.writeHead(cached?304:status,{'Cache-Control':'private, '+cacheControl,ETag:etag,...headers});
  res.end(cached?undefined:bytes);
}
const tileAge=(fresh,stale)=>`max-age=${fresh}, stale-while-revalidate=${stale}`;
// `etag` marks a private, revalidated response: an unchanged library costs a 304 instead of a re-download.
// Never rejects: handlers return this promise without awaiting it.
const zipped=entry=>entry.gz??=gz(entry.raw).catch(e=>{delete entry.gz;throw e;});
const json = async (res, status, value, {raw,etag,entry}={}) => {
  try{
    let payload=entry?.raw??raw??JSON.stringify(value);const headers={'Content-Type':'application/json','Cache-Control':etag?'private, no-cache':'no-store','Vary':'Accept-Encoding',...(etag?{ETag:etag}:{})};
    if(payload.length>=1024&&acceptsGzip(res.req)){payload=entry?await zipped(entry):await gz(payload);headers['Content-Encoding']='gzip';}
    if(res.destroyed||res.headersSent)return;
    res.writeHead(status,headers);res.end(payload);
  }catch(e){console.error(e);res.destroy();}
};
const maxBody=16*1024*1024,tooLarge=()=>Object.assign(Error('Request too large.'),{status:413});
// Chunks are joined once: appending each to a string re-measured the whole body per chunk and split multi-byte characters at chunk boundaries.
// Nesting deeper than any stored shape (about 8 levels) is refused before parsing: later JSON.stringify calls would throw on it.
function tooDeep(buf,max=64){let depth=0,str=false;for(let i=0;i<buf.length;i++){const c=buf[i];if(str){if(c===92)i++;else if(c===34)str=false;}else if(c===34)str=true;else if(c===91||c===123){if(++depth>max)return true;}else if(c===93||c===125)depth--;}return false;}
async function body(req,max=maxBody) {if(Number(req.headers['content-length'])>max)throw tooLarge();const chunks=[];let size=0;for await (const c of req) {size+=c.length;if(size>max)throw tooLarge();chunks.push(c);}
  const buf=Buffer.concat(chunks,size);if(tooDeep(buf))throw Error('Request is nested too deeply.');try{return JSON.parse(buf.toString());}catch{throw new Error('Invalid JSON.');}}
// Library ETags are signed with an id made at each start, so none survives a restart.
const boot=randomBytes(6).toString('hex');
// Recorded tracks for snapping: parsed once per person per library change.
// Each hike is kept as its recorded segments (split at pauses, filled-in guesses left out) with a bounding box, so
// neither snapping nor gap filling ever treats a guess or a paused drive as a walked path.
const pointsIn=segments=>segments.reduce((n,s)=>n+s.length,0);
const trackCache=weighedCache(2e6);
const boxOf=pts=>pts.reduce((b,p)=>({s:Math.min(b.s,p.lat),n:Math.max(b.n,p.lat),w:Math.min(b.w,p.lng),e:Math.max(b.e,p.lng)}),{s:90,n:-90,w:180,e:-180});
function ownTracks(owner){
  const rev=libraryRevision.get(owner,'activities'),key=rev.key,hit=trackCache.get(owner);if(hit?.key===key)return hit.tracks;
  const tracks=db.prepare("SELECT body FROM documents WHERE owner=? AND kind='activities' AND json_valid(body)").all(owner).map(r=>{const b=JSON.parse(r.body);return {id:b.id,routeId:b.routeId??null,segments:recordedSegments(b),box:boxOf(b.points||[])};});
  trackCache.set(owner,{key,tracks},1+tracks.reduce((n,t)=>n+pointsIn(t.segments),0));return tracks;
}
// What decides a person's walked tracks, without reading a body: their own hikes, each grant they hold (id, owner,
// scope, level) and whether its owner is still a member, and the hikes of everyone sharing with them (ids and versions
// from the library index). Every save, move between folders and folder rename gives an item a new version; creating,
// changing, declining, revoking or pruning a grant changes the grant rows; a write by another process changes
// data_version. Any of these makes a new revision, so a cached answer is never used after the change.
const heldGrants=db.prepare('SELECT id,owner,scope,level FROM grants WHERE grantee=? ORDER BY id'),dataVersion=db.prepare('SELECT data_version AS v FROM pragma_data_version');
function walkedRevision(owner){
  const parts=[owner,dataVersion.get().v,libraryRevisionRow.get(owner,'activities').every];
  if(authMode==='tailscale'){const seen=new Set();for(const g of heldGrants.all(owner)){const member=allowedLogins.has(g.owner);parts.push([g.id,g.owner,g.scope,g.level,member]);
    if(member&&!seen.has(g.owner)){seen.add(g.owner);parts.push([g.owner,libraryRevisionRow.get(g.owner,'activities').every]);}}}
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
const walkedCache=weighedCache(2e6);
function walkedTracks(owner,rev=walkedRevision(owner)){
  const hit=walkedCache.get(owner);if(hit?.rev===rev)return hit.tracks;
  const shared=authMode==='tailscale'?grants.received(owner,allowedLogins).filter(d=>d.kind==='activities').flatMap(d=>recordedSegments(d)):[];
  const tracks=[...ownTracks(owner).flatMap(t=>t.segments),...shared].map(points=>({points}));
  return walkedCache.set(owner,{rev,tracks},1+pointsIn(tracks.map(t=>t.points))).tracks;
}
// The map network joined with a person's walked tracks, for lenient snapping. Keyed on the mapped network itself, the
// person, their walked-track revision and the box (on a 0.02° grid, so neighbouring taps share it), so repeated taps
// reuse the merged network and its routing graph; never shared between people. Each entry holds a copy of the area
// and a graph, so the cache is weighed by the area's stored size (32 million characters, MERGED_NETWORKS_MB; 8 at most)
// and an entry goes when its area leaves the network memo.
const mergedNets=weighedCache((Number(process.env.MERGED_NETWORKS_MB)||32)*1e6,8),netIds=new WeakMap();let netSeq=0;
function learnedNetwork(owner,mapped,box){
  if(!netIds.has(mapped))netIds.set(mapped,++netSeq);
  mergedNets.prune(e=>!networks.holds(e.mapped));
  const rev=walkedRevision(owner),key=JSON.stringify([netIds.get(mapped),owner,rev,box.south,box.west,box.north,box.east]),hit=mergedNets.get(key);
  if(hit&&hit.owner===owner&&hit.mapped===mapped)return hit.learned;
  const learned=withTracks(mapped,walkedTracks(owner,rev),box);
  return mergedNets.set(key,{owner,mapped,learned},Math.max(1,networks.chars(mapped))).learned;
}
// Per-person caches hold a busy evening's worth of people: index lists for 64 people's three kinds, stored lists (which
// keep whole bodies) up to 64 MiB in all, and suggestion counts (activityCache, small) for 128 people.
const indexCache=new Map(),lists=weighedCache(64*2**20);
// A library's revision covers every item's id and version (read from the owner/kind/updated index), so any edit changes
// it, even one whose new version stays below another item's (count and newest version alone would miss that).
const libraryRevisionRow=db.prepare("SELECT coalesce(group_concat(id||'@'||updated,','),'') AS every FROM documents WHERE owner=? AND kind=?");
const libraryRevision={get:(owner,kind)=>({key:createHash('sha256').update(libraryRevisionRow.get(owner,kind).every).digest('hex')})};
const activityVersions=db.prepare("SELECT id,updated FROM documents WHERE owner=? AND kind='activities'");
const paceActivity=db.prepare("SELECT body FROM documents WHERE owner=? AND id=? AND kind='activities'");
const cachedPace=createPaceCache(owner=>activityVersions.iterate(owner),(owner,id)=>JSON.parse(paceActivity.get(owner,id).body));
function ownPace(owner){return cachedPace(owner,libraryRevision.get(owner,'activities').key);}
const staticCache=new Map(),networkPayloads=new WeakMap(),activityCache=new Map();
// Local writes and commits through other connections both invalidate suggestion counts (including grants and declines).
const activityRevision=db.prepare('SELECT total_changes() AS local, data_version AS external FROM pragma_data_version');
const mime = {'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.json':'application/json','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.webmanifest':'application/manifest+json'};
// The likely path across a gap in a hike (g from gapEnds). Candidates, most trusted first: this hike's own other pass
// (an out & back), the planned route it followed, your earlier hikes there, the trail network, a straight line. Only
// recorded segments are searched: never across this gap, another pause, or an earlier fill. `trailWait` bounds the
// trail-network lookup (ms), for fills made while a hike is being saved.
async function gapPath(owner,item,g,{trailWait=Infinity}={}){
  const A=item.points[g.a],B=item.points[g.b],tagged=(source,c)=>c&&{...c,source};
  const candidates=[tagged('outAndBack',pathAlong(item,A,B,{skip:[A,B]}))];
  if(item.routeId){const route=db.prepare("SELECT body FROM documents WHERE owner=? AND kind='routes' AND id=?").get(owner,item.routeId);if(route){const r=JSON.parse(route.body);candidates.push(tagged('route',pathAlong({points:r.points},A,B)));}}
  // Your other hikes (same route first), from the parsed cache; only those whose area covers both ends are searched.
  const pad=.001,covers=b=>b.s-pad<=Math.min(A.lat,B.lat)&&b.n+pad>=Math.max(A.lat,B.lat)&&b.w-pad<=Math.min(A.lng,B.lng)&&b.e+pad>=Math.max(A.lng,B.lng);
  const others=ownTracks(owner).filter(t=>t.id!==item.id&&covers(t.box)).sort((x,y)=>(y.routeId===item.routeId)-(x.routeId===item.routeId)).slice(0,100);
  candidates.push(tagged('history',others.flatMap(t=>t.segments.map(seg=>pathAlong({points:seg},A,B))).filter(Boolean).sort((x,y)=>x.m-y.m)[0]));
  // The trail network: "no path here" just means no candidate; a download or service failure is reported.
  let trailsUnavailable=false;
  if(g.straight<=25000){try{const osm=await Promise.race([networks.get([A,B]),...(Number.isFinite(trailWait)?[new Promise((_,no)=>setTimeout(()=>no(Error('slow')),trailWait))]:[])]),r=routeOnGraph(osm,A,B,{maxSnap:200});candidates.push(tagged('trails',{points:r.points,m:r.distance}));}
    catch(e){if(!/walkable|disconnected/i.test(e?.message||''))trailsUnavailable=true;}}
  candidates.push({points:[A,B],m:g.straight,source:'straight'});
  return {pick:choosePath(candidates,g.straight,g.walked),candidates,trailsUnavailable};
}
// A Watch or Health hike's brief GPS drop-outs (gpsBlips) are filled in as it is saved: dotted, marked assumed, and
// never across a long drop (those are told, and offered, on the hike's page).
async function fillBlips(owner,item){
  for(let n=0;n<40;n++){const g=gpsBlips(item)[0];if(!g)break;const {pick}=await gapPath(owner,item,g,{trailWait:3000});item=fillGap(item,g.i,pick.points,pick.source);}
  return item;
}
const recheckStreams=()=>{live.recheck();liveGroups.streams.recheck();};
// Requests to join: a push to the owner's iPhones; approval sends a TestFlight invite when App Store Connect is set up.
const joinAlerts=new JoinAlerts({db,apns:permitWatcher.apns,owner:legacyOwner});
const testflight=TestFlight.fromEnv();
async function inviteTester(id){
  const account=googleAccounts.account(id);if(!account)return;
  if(!testflight)return googleAccounts.setTestflight(id,'manual');
  const result=await testflight.invite(account);
  googleAccounts.setTestflight(id,result.status,result.reason);
  if(result.status==='failed')console.warn('TestFlight invite failed:',result.reason);
}
const handleGoogle=google&&googleRoutes(google,googleAccounts,people,{
  readBody:body,verifyApple:appleVerifier(),onRevoke:recheckStreams,onJoin:refreshMembers,
  onRequest:({name})=>{joinAlerts.notify(name).catch(()=>{});}
});
const handleOwner=googleAccounts&&ownerApi({members:googleAccounts,people,tailscale:tailscaleLogins,ownerLogin:legacyOwner,origin:google?.origin,readBody:body,json,inviteTester,
  onChange:()=>{refreshMembers();recheckStreams();}});
const handler=async(req,res)=>{
  res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','strict-origin-when-cross-origin');res.setHeader('X-Frame-Options','DENY');
  try {
    // Parsed inside the try: a malformed request target must answer 400, not reject the handler.
    if(req.viaPublic&&req.headers.host!==google.host)return json(res,421,{error:'Unexpected public host.'});
    const url=new URL(req.url,'http://localhost');
    const listenerOrigin=req.viaPublic?google.origin:publicOrigin;
    // The privacy policy is public on every listener (Google's sign-in screen links to it).
    if(url.pathname==='/privacy'&&(req.method==='GET'||req.method==='HEAD'))return privacyPage(res);
    // Universal links for invites. Only the public server has them (Apple fetches this file without a session).
    if(url.pathname==='/.well-known/apple-app-site-association'&&req.viaPublic&&(req.method==='GET'||req.method==='HEAD')){
      res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'public, max-age=3600'});return res.end(req.method==='HEAD'?undefined:appSiteAssociation);}
    if(url.pathname==='/welcome'||url.pathname.startsWith('/auth/')||url.pathname.startsWith('/invite/')){
      if(!req.viaPublic)return json(res,404,{error:'Not found.'});
      if(!requestOriginAllowed(req,publicOrigin,google?.origin))return json(res,403,{error:'Cross-origin request refused.'});
      return await handleGoogle(req,res,url);
    }
    const publicUser=req.viaPublic?googleIdentity(req,google.secret,googleAccounts):null;
    if(url.pathname==='/healthz'){
      if(req.viaPublic&&!publicUser)return json(res,401,{error:'Sign in with Google.'});
      return json(res,200,{ok:true});
    }
    if(authMode==='development'&&!loopbackHostAllowed(req)) return json(res,421,{error:'Development mode only answers localhost.'});
    if(url.pathname.startsWith('/api/')) {
      if(req.viaPublic&&!publicUser)return json(res,401,{error:'Sign in with Google.',signIn:'/welcome'});
      if(publicUser){
        req.googleEmail=publicUser.key;
        req.googleSessionValid=()=>!!googleIdentity(req,google.secret,googleAccounts);
      }
      const origin = req.headers.origin;
      if (!requestOriginAllowed(req,publicOrigin,google?.origin)) return json(res,403,{error:'Cross-origin request refused.'});
      if(url.pathname==='/api/shared'){
        const lookup=()=>shares.find((req.headers.authorization||'').replace(/^Bearer /,''),authMode==='tailscale'?allowedLogins:null);
        const share=lookup();if(!share)return json(res,401,{error:'This sharing link is invalid, expired, or revoked.'});
        if(req.method==='GET')return json(res,200,{scope:share.scope,permission:share.permission,expires:share.expires,documents:shares.documents(share)});
        if(req.method==='POST'){const value=await body(req),current=lookup();if(!current)return json(res,401,{error:'This sharing link is invalid, expired, or revoked.'});return json(res,200,shares.contribute(current,value));}
        return json(res,405,{error:'This sharing link cannot edit or delete content.'});
      }
      const ip=req.socket.remoteAddress;
      if(url.pathname==='/api/login' && req.method==='POST'&&authMode==='token') {
        if(signInBlocked(ip))return tooManyAttempts(res);
        const value=await body(req,4096);
        // Other requests can reach the limit while the body is arriving.
        if(signInBlocked(ip))return tooManyAttempts(res);
        if(!equal(String(value?.token||''),token)){recordFailedAttempt(ip);return json(res,401,{error:'Incorrect access token.'});}
        attempts.delete(ip);
        const expiry=Date.now()+86400000*7, signature=createHmac('sha256',token).update(String(expiry)).digest('hex');
        const sid=`${expiry}.${signature}`;
        res.setHeader('Set-Cookie',`rc_session=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${origin?.startsWith('https:')?'; Secure':''}`);
        return json(res,200,{ok:true});
      }
      const sid=(req.headers.cookie||'').split('; ').find(x=>x.startsWith('rc_session='))?.slice(11)||'';
      const [expiry, signature='']=sid.split('.');
      const identity=req.viaPublic?publicUser:authMode==='tailscale'?(req.viaCaddy?caddyIdentity(req,proxySecret,tailscaleLogins):tailscaleIdentity(req,tailscaleLogins)):authMode==='development'&&['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)?{login:'developer@localhost',name:'Local development'}:null;
      const sessionOK=authMode==='token'&&Number(expiry)>Date.now()&&equal(signature,createHmac('sha256',token).update(expiry||'').digest('hex'));
      let bearerOK=false;
      if(authMode==='token'&&!sessionOK&&req.headers.authorization){
        if(signInBlocked(ip))return tooManyAttempts(res);
        bearerOK=equal(req.headers.authorization.replace(/^Bearer /,''),token);
        if(!bearerOK)recordFailedAttempt(ip);
      }
      if(!identity&&!sessionOK&&!bearerOK)return json(res,401,{auth:authMode,error:authMode==='tailscale'?'This Tailscale account is not invited to this server. Turn on Tailscale with an invited account, or ask the owner to add you. No app token is needed.':authMode==='token'?'Sign in with this server’s access token.':'Local authentication required.'});
      // Every stored item below is read and written only within the signed-in person's library.
      const owner=identity?identity.login.toLowerCase():legacyOwner;
      // The iPhone names the account it is syncing: a Tailscale switch between its requests must not mix two libraries.
      const expectedAccount=req.headers['x-rc-account'];
      if(identity&&typeof expectedAccount==='string'&&expectedAccount.toLowerCase()!==owner)return json(res,409,{error:req.viaPublic?'The Google account changed during this sync. Try again.':'The Tailscale account changed during this sync. Nothing was read or saved; tap Sync again.'});
      if(identity)people.seen(owner,identity.name);
      if(req.viaPublic&&['/api/login','/api/logout'].includes(url.pathname))return json(res,404,{error:'Not found.'});
      if(url.pathname==='/api/login'){
        if(authMode==='token'){res.setHeader('Allow','POST');return json(res,405,{error:'Use POST to sign in with an access token.'});}
        return json(res,410,{error:'App token sign-in has been replaced by automatic Tailscale identity.'});
      }
      if(url.pathname==='/api/logout'&&req.method==='POST'){if(authMode!=='token')return json(res,200,{ok:true,message:'Your Tailscale connection manages authentication. Switch or disconnect accounts in Tailscale.'});res.setHeader('Set-Cookie','rc_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');return json(res,200,{ok:true});}
      // The owner (OWNER_LOGIN on any listener, or a Google/Apple account linked to it) manages members.
      const isOwner=authMode==='tailscale'&&!!identity&&owner===legacyOwner;
      if(url.pathname.startsWith('/api/owner/')){
        if(!isOwner||!handleOwner)return json(res,403,{error:'Only the owner can manage members.'});
        return await handleOwner(req,res,url,owner);
      }
      // A public-server session reports auth 'google' whichever provider signed in (provider says which).
      if(url.pathname==='/api/session')return json(res,200,{ok:true,auth:req.viaPublic?'google':authMode,owner:isOwner,...(req.viaPublic?{signOut:'/auth/logout',provider:identity.via}:{}),user:identity&&{...identity,login:owner,name:people.name(owner,req.viaPublic?owner:undefined),chosenName:people.chosen(owner),color:people.color(owner),units:people.units(owner)},palette:PALETTE,origin:listenerOrigin?listenerOrigin.split(',')[0].trim():null,mapboxToken,vectorBasemap:!!basemapURL});
      // The name others see this person by (empty goes back to the tailnet's name), or the color of what they draw.
      if(url.pathname==='/api/me'&&req.method==='PUT'){const v=await body(req);
        if(v&&Object.hasOwn(v,'units'))return json(res,200,{units:people.chooseUnits(owner,v.units,v.at)});
        if(v&&Object.hasOwn(v,'color'))return json(res,200,{color:people.chooseColor(owner,typeof v.color==='string'?v.color:'')});
        return json(res,200,{name:people.choose(owner,v?.name)});}
      if(url.pathname==='/api/members'&&req.method==='GET')return json(res,200,authMode==='tailscale'?[...allowedLogins].filter(l=>l!==owner).map(l=>({...memberIdentity(l),color:people.color(l)})):[]);
      if(url.pathname==='/api/pace'){
        if(req.method!=='GET')return json(res,405,{error:'Use GET.'});
        if(url.searchParams.size)return json(res,400,{error:'Pace takes no parameters.'});
        return json(res,200,ownPace(owner));
      }
      if(url.pathname==='/api/member-settings'){
        if(req.method==='GET')return json(res,200,groupHikes.settings(owner));
        if(req.method==='PUT')return json(res,200,groupHikes.setSettings(owner,await body(req)));
        return json(res,405,{error:'Use GET or PUT.'});
      }
      const companionPath=url.pathname.match(/^\/api\/activities\/([a-zA-Z0-9_-]{1,100})\/companions$/);
      if(companionPath&&req.method==='GET')return json(res,200,groupHikes.companions(owner,companionPath[1],authMode==='development'?null:allowedLogins));
      // "I forgot to resume": a preview of your own hike with pause i filled by the most likely path. Candidates, most
      // trusted first: this hike's own other pass (an out & back), the planned route it followed, your earlier hikes
      // (same route first), the trail network, a straight line. The step counter's distance picks among them. Nothing
      // is saved here; the page saves the preview like any edit.
      // An older Watch or Health hike opened on its page: its brief GPS drop-outs are filled now, as new ones are on upload.
      const blipPath=url.pathname.match(/^\/api\/activities\/([a-zA-Z0-9_-]{1,100})\/fill-blips$/);
      if(blipPath&&req.method==='POST'){const row=db.prepare("SELECT body,updated FROM documents WHERE owner=? AND kind='activities' AND id=?").get(owner,blipPath[1]);
        if(!row)return json(res,404,{error:'Not found.'});const item=JSON.parse(row.body);
        if(item.source==='ios'||!gpsBlips(item).length)return json(res,200,{...item,updatedAt:row.updated});
        const filled=validateDocument(await fillBlips(owner,item),true),now=Date.now(),last=Date.parse(row.updated),updatedAt=new Date(Math.max(now,Number.isFinite(last)?last+1:0)).toISOString(),doc={...filled,id:item.id,updatedAt};
        const done=db.prepare("UPDATE documents SET body=?,updated=? WHERE owner=? AND kind='activities' AND id=? AND updated=?").run(JSON.stringify(doc),updatedAt,owner,item.id,row.updated);
        if(!done.changes)return json(res,409,{error:'This item changed on another device since you opened it.',conflict:true});
        wantSoon();return json(res,200,doc);}
      const fillPath=url.pathname.match(/^\/api\/activities\/([a-zA-Z0-9_-]{1,100})\/fill-gap$/);
      if(fillPath&&req.method==='POST'){const v=await body(req),row=db.prepare("SELECT body FROM documents WHERE owner=? AND kind='activities' AND id=?").get(owner,fillPath[1]);
        if(!row)return json(res,404,{error:'Not found.'});const item=JSON.parse(row.body),i=v?.pause,g=Number.isInteger(i)?gapEnds(item,i):null;
        if(!g)throw Error('That pause has no gap to fill.');
        const {pick,candidates,trailsUnavailable}=await gapPath(owner,item,g);
        return json(res,200,{doc:fillGap(item,i,pick.points,pick.source),source:pick.source,metres:Math.round(pick.m),straight:Math.round(g.straight),...(Number.isFinite(g.walked)?{walked:g.walked}:{}),
          ...(trailsUnavailable?{trailsUnavailable:true}:{}),options:candidates.filter(c=>c?.points?.length>1).map(c=>({source:c.source,metres:Math.round(c.m)}))});}
      const groupSharePath=url.pathname.match(/^\/api\/activities\/([a-zA-Z0-9_-]{1,100})\/share-with-group$/);
      if(groupSharePath&&req.method==='POST'){
        // The body only names who the button showed (checked against the server's own list); it never chooses recipients.
        const v=await body(req);return json(res,200,groupHikes.shareWithGroup(owner,groupSharePath[1],authMode==='tailscale'?allowedLogins:new Set(),Array.isArray(v?.expected)&&v.expected.every(l=>typeof l==='string')?v.expected:null));
      }
      // Sending a route from a computer to a phone, which saves it for offline use when the app next opens there.
      if(url.pathname==='/api/devices'&&req.method==='GET')return json(res,200,devices.list(owner));
      if(url.pathname==='/api/devices'&&req.method==='POST')return json(res,200,devices.hello(owner,await body(req)));
      {const m=url.pathname.match(/^\/api\/devices\/([a-zA-Z0-9_-]{8,64})(?:\/(send|done))?$/);
        if(m&&m[2]&&req.method==='POST'){const v=await body(req);return json(res,200,m[2]==='done'?devices.done(owner,m[1],v?.route,v?.sent):v?.area?devices.sendArea(owner,m[1],v.area):devices.send(owner,m[1],v?.route));}
        if(m&&!m[2]&&req.method==='DELETE')return json(res,200,devices.forget(owner,m[1]));
        if(m&&!m[2]&&req.method==='PATCH'){const v=await body(req);return json(res,200,devices.rename(owner,m[1],v?.name));}}
      if(url.pathname==='/api/grants'&&req.method==='GET')return json(res,200,grants.given(owner).map(g=>({...g,granteeName:people.name(g.grantee)})));
      // Grant changes recheck open live streams at once: a revoked or view-only editor stops receiving updates.
      // The person it is shared with hears of a new share (or a new level) at once, in any tab they have open.
      if(url.pathname==='/api/grants'&&req.method==='POST'){const {changed,...g}=grants.create(await body(req),owner,authMode==='tailscale'?allowedLogins:new Set());live.recheck();
        if(g.scope.kind==='routes'&&g.level!=='suggest')proposals.remove(owner,g.scope.id,g.grantee);nudge(owner);
        if(changed)live.broadcast(userRoom(g.grantee),'shared',{grantId:g.id,level:g.level,kind:g.scope.kind||'folder',name:sharedName(owner,g.scope),sharedBy:owner,sharedByName:people.name(owner)});
        return json(res,200,g);}
      if(url.pathname.startsWith('/api/grants/')&&req.method==='DELETE'){const id=url.pathname.slice('/api/grants/'.length),g=grants.given(owner).find(x=>x.id===id);
        grants.revoke(id,owner);live.recheck();if(g?.scope.kind==='routes')proposals.remove(owner,g.scope.id,g.grantee);nudge(owner);if(g)live.broadcast(userRoom(g.grantee),'unshared',{grantId:id});return json(res,200,{ok:true});}
      {const lg=url.pathname.match(/^\/api\/live-groups(?:\/(mine|join|[0-9a-f]{24})(?:\/(invites|members|accept|decline|join-tokens|control|command|position|vitals|leave|end|lead|live)(?:\/([^/]{1,320}))?)?)?$/);
        if(lg)return await liveGroupRoute(req,res,url,owner,lg);}
      // Your own notifications (a route shared with you), for as long as the app is open.
      if(url.pathname==='/api/me/live'){if(req.method!=='GET')return json(res,405,{error:'Use GET.'});const client=clientOf(url.searchParams.get('client'));if(!client)throw Error('Invalid live client.');
        live.join(userRoom(owner),req,res,{login:owner,name:people.name(owner),color:people.color(owner),client,check:()=>authMode!=='tailscale'||allowedLogins.has(owner),hello:{}});return;}
      if(url.pathname.startsWith('/api/shared-with-me/')&&req.method==='DELETE'){const gid=url.pathname.slice('/api/shared-with-me/'.length),left=db.prepare("SELECT owner,json_extract(scope,'$.id') AS rid FROM grants WHERE id=? AND grantee=?").get(gid,owner);grants.decline(gid,owner);if(left?.rid)proposals.remove(left.owner,left.rid,owner);if(left)nudge(left.owner);live.recheck();return json(res,200,{ok:true});}
      // Revalidated like the library lists. The ETag signs this person, the filter and the exact answer, so any change to
      // a grant, a shared item, a displayed name or membership gives a new one, and one person's never matches another's.
      if(url.pathname==='/api/shared-with-me'&&req.method==='GET'){const kind=url.searchParams.get('kind');
        const raw=JSON.stringify((authMode==='tailscale'?grants.received(owner,allowedLogins):[]).filter(d=>!kind||d.kind===kind).map(d=>({...d,sharedByName:people.name(d.sharedBy),...(d.editedBy?{editedByName:people.name(d.editedBy)}:{})})));
        const etag=`"${createHmac('sha256',boot).update(JSON.stringify([owner,kind])+'\n').update(raw).digest('hex').slice(0,24)}"`;
        if(req.headers['if-none-match']===etag){res.writeHead(304,{'Cache-Control':'private, no-cache',ETag:etag,'Vary':'Accept-Encoding'});return res.end();}
        return json(res,200,null,{raw,etag});}
      if(url.pathname==='/api/shares'&&req.method==='GET')return json(res,200,shares.list(owner));
      if(url.pathname==='/api/shares'&&req.method==='POST')return json(res,200,shares.create(await body(req),owner));
      if(url.pathname.startsWith('/api/shares/')&&req.method==='DELETE'){shares.revoke(url.pathname.slice('/api/shares/'.length),owner);return json(res,200,{ok:true});}
      if(url.pathname==='/api/folders'&&req.method==='PATCH'){
        const v=await body(req);if(!v||typeof v.name!=='string'||!v.name.trim()||v.name.length>120||typeof v.newName!=='string'||v.newName.length>120)throw Error('Invalid folder name.');const name=v.name,newName=v.newName.trim(),now=Date.now();
        let rows;db.exec('BEGIN IMMEDIATE');try{
          // An empty destination can still have readers through a link or a person-to-person grant.
          if(newName&&newName!==name&&db.prepare(`SELECT 1 FROM documents WHERE owner=:owner AND json_valid(body) AND json_extract(body,'$.folder')=:folder
            UNION ALL SELECT 1 FROM shares WHERE owner=:owner AND json_extract(scope,'$.folder')=:folder AND expires>:now
            UNION ALL SELECT 1 FROM grants WHERE owner=:owner AND json_extract(scope,'$.folder')=:folder LIMIT 1`).get({owner,folder:newName,now}))throw Error(`A folder named “${newName}” already exists. Choose another name; merging folders could share items you did not mean to share.`);
          // updatedAt is each record's conflict version: it must strictly increase, as on PUT.
          rows=db.prepare("SELECT id,kind,body,updated FROM documents WHERE owner=? AND json_valid(body) AND json_extract(body,'$.folder')=?").all(owner,name);const update=db.prepare('UPDATE documents SET body=?,updated=? WHERE owner=? AND id=?');for(const row of rows){const last=Date.parse(row.updated),updatedAt=row.updated=new Date(Math.max(now,Number.isFinite(last)?last+1:0)).toISOString(),document={...JSON.parse(row.body),folder:newName,updatedAt};update.run(JSON.stringify(document),updatedAt,owner,row.id);}if(newName)db.prepare("UPDATE shares SET scope=json_set(scope,'$.folder',?) WHERE owner=? AND json_extract(scope,'$.folder')=?").run(newName,owner,name);else db.prepare("DELETE FROM shares WHERE owner=? AND json_extract(scope,'$.folder')=?").run(owner,name);grants.renameFolder(owner,name,newName);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}
        // Anyone with one of these routes open takes the new version; their next save would otherwise be a conflict.
        for(const row of rows)if(row.kind==='routes')announce(owner,row.id,null,owner,row.updated);
        return json(res,200,{ok:true,updated:rows.length});
      }
      // Driving directions to a trailhead: the nearest point a car can reach (a road you may drive), looked for in the
      // usual area round it (most often already downloaded), then about 3 km round. With none, the trailhead itself.
      if(url.pathname==='/api/trailhead-access'){if(req.method!=='GET')return json(res,405,{error:'Use GET.'});const q=k=>url.searchParams.get(k),p={lat:Number(q('lat')),lng:Number(q('lng'))};if(!q('lat')?.trim()||!q('lng')?.trim()||!validCoordinate(p))throw Error('Invalid trailhead.');
        for(const margin of [undefined,.03]){let net;try{net=await networks.get([p],{margin});}catch{break;}const r=nearestRoad(net,p);if(r)return json(res,200,r);}
        return json(res,200,{lat:p.lat,lng:p.lng,metres:0,road:'',none:true});}
      if(url.pathname==='/api/snap'&&req.method==='POST'){const v=await body(req);if(!validCoordinate(v?.start)||!validCoordinate(v?.end))throw Error('Invalid route endpoints.');
        // Routed on the trails around the two points, over a wider area when the way between them leaves it (lib/network.mjs).
        return json(res,200,await routeWidening(async margin=>{const mapped=await networks.get([v.start,v.end],{sidewalks:true,margin});
        // Lenient snapping also follows trails the person has walked (their tracks and tracks shared with them).
        // The box is rounded outward to a 0.02° grid: a larger box only ever adds more of the tracks this person may use.
        const pad=Math.max(.02,margin||0),out=(x,f)=>f(x*50)/50,box={south:out(Math.min(v.start.lat,v.end.lat)-pad,Math.floor),north:out(Math.max(v.start.lat,v.end.lat)+pad,Math.ceil),west:out(Math.min(v.start.lng,v.end.lng)-pad,Math.floor),east:out(Math.max(v.start.lng,v.end.lng)+pad,Math.ceil)};
        const learned=v.lenient===true?learnedNetwork(owner,mapped,box):null,opts={maxSnap:v.lenient===true?1500:200,reuse:true};
        // Your hiked tracks may only help: if routing with them fails (a track lying exactly on a trail's own points can
        // disconnect the merged graph), route on the mapped trails alone.
        let route=null,withYours=false;
        if(learned?.used){try{route=routeOnGraph(learned.network,v.start,v.end,opts);withYours=true;}catch{}}
        // Sidewalk data may only help too: if the route fails with it, route on the plain map.
        if(!route)try{route=routeOnGraph(mapped,v.start,v.end,opts);}catch(e){const plain=await networks.get([v.start,v.end],{margin});if(plain===mapped)throw e;route=routeOnGraph(plain,v.start,v.end,opts);}
        return {...route,mapOnly:!learned?.used,stale:!!mapped.stale,usedTracks:withYours&&route.points.some(learned.isTrackPoint)};}));}
      // A name for a recorded track from the summits and named trails it passes (the iPhone names a hike recorded without
      // a planned route this way). The track is only read; nothing is stored.
      if(url.pathname==='/api/suggest-name'&&req.method==='POST'){const v=await body(req);if(!Array.isArray(v?.points)||v.points.length<2||v.points.length>100000||v.points.some(p=>!validCoordinate(p)))throw Error('Invalid hike coordinates.');
        const lats=v.points.map(p=>p.lat),lngs=v.points.map(p=>p.lng),sw={lat:Math.min(...lats),lng:Math.min(...lngs)},ne={lat:Math.max(...lats),lng:Math.max(...lngs)};
        if(distance([sw,ne])>25000)return json(res,200,{name:''});
        const {cached:_c,fetchedAt:_f,...osm}=await networks.get([sw,ne]);
        // The place the outing was headed to (a café, a shop) names it when no summit does.
        const goal=destinationOf(v.points,{outAndBack:v.outAndBack===true}),place=goal?await places.near(goal):null;
        const shape=routeShape(v.points);return json(res,200,{name:composeName({...describeTrack(osm,v.points),loop:shape==='loop',outAndBack:shape==='outAndBack',place,length:pathLength(v.points)})});}
      if(url.pathname==='/api/place-near'&&req.method==='POST'){const v=await body(req);if(!validCoordinate(v))throw Error('Invalid coordinates.');const place=await places.near({lat:v.lat,lng:v.lng});return json(res,200,{place:place&&{name:place.name,kind:place.kind}});}
      // One NETWORK_CELL square of the walking network (public/offline-network.js), saved with offline maps so routes can be
      // snapped and edited with no signal. GET, so the offline map downloader fetches, retries and cleans it up like a tile.
      {const m=req.method==='GET'&&url.pathname.match(/^\/api\/network-cell\/(-?\d{1,4})\/(-?\d{1,5})\.json$/);
        if(m){const i=+m[1],j=+m[2];if(Math.abs(i)>=85*50||Math.abs(j)>=180*50)throw Error('Invalid network cell.');
          // A hair inside the cell's edges, so the area rounds to exactly this cell (lib/network.mjs area()).
          const area=await networks.get([{lat:(i+1e-6)/50,lng:(j+1e-6)/50},{lat:(i+1-1e-6)/50,lng:(j+1-1e-6)/50}],{sidewalks:true,margin:0});
          const {cached:_c,fetchedAt:_f,plain:_p,...network}=area;return json(res,200,network);}}
      if(url.pathname==='/api/network'&&req.method==='POST'){const v=await body(req);const area=await networks.get(v?.points,{sidewalks:v?.sidewalks===true});
        let entry=networkPayloads.get(area);
        if(!entry){const {cached:_c,fetchedAt:_f,plain:_p,...network}=area;entry={raw:JSON.stringify(network)};
          if(entry.raw.length<=4*1024*1024)networkPayloads.set(area,entry);}
        return json(res,200,null,{entry});}
      if(url.pathname==='/api/hike-elevation'&&req.method==='POST'){
        const hike=validateDocument(await body(req),true);
        return json(res,200,{...await fillHikeTerrain(hike,terrain),id:"profile"});
      }
      if(url.pathname==='/api/elevation'&&req.method==='POST'){const v=await body(req);if(!Array.isArray(v?.points)||v.points.length<2||v.points.length>100000||v.points.some(p=>!validCoordinate(p)))throw Error('Invalid profile coordinates.');
        // Stretches under or over a structure: the ground there is a road embankment or a cut, not the path. Best effort:
        // a slow map download only means the profile is drawn without that correction.
        // A paused recorded track arrives as one list with breaks (indices where a segment starts): the profile adds no
        // distance across a pause. Crossings are measured along one continuous line, so they are skipped then.
        const breaks=new Set(Array.isArray(v.breaks)?v.breaks.filter(i=>Number.isInteger(i)&&i>0&&i<v.points.length):[]);
        const found=breaks.size?[]:await Promise.race([routeCrossings(v.points).then(r=>r.crossings),new Promise(r=>setTimeout(()=>r([]),8000))]).catch(()=>[]);
        return json(res,200,{...await terrain.profile(v.points,{spans:found.filter(c=>c.kind!=='unknown').map(c=>[c.from,c.to]),breaks}),crossings:found});}
      // Straight lines over open water: for each line, its longest stretch over a lake or the sea and whether its ends are
      // in one. Without a basemap the answer is "unknown" (available:false) and the editor lets the line through.
      if(url.pathname==='/api/water'&&req.method==='POST'){const v=await body(req),lines=v?.lines;
        if(!Array.isArray(lines)||!lines.length||lines.length>20||lines.some(l=>!Array.isArray(l)||l.length<1||l.length>200||l.some(p=>!validCoordinate(p)))||lines.some(l=>distance(l)>70000))throw Error('Invalid water check.');
        if(!water)return json(res,200,{available:false,lines:lines.map(()=>({run:0,start:false,end:false}))});
        try{const out=[];for(const l of lines)out.push(await water.check(l));return json(res,200,{available:true,lines:out});}
        catch{return json(res,200,{available:false,lines:lines.map(()=>({run:0,start:false,end:false}))});}}
      if(url.pathname==='/api/crossings'&&req.method==='POST'){const v=await body(req);if(!Array.isArray(v?.points)||v.points.length<2||v.points.length>100000||v.points.some(p=>!validCoordinate(p)))throw Error('Invalid route coordinates.');
        return json(res,200,{...await routeCrossings(v.points),attribution:'© OpenStreetMap contributors (ODbL)'});}
      // Legacy clients always receive up to 64 samples per side. New clients opt into the mountain relief probe.
      if(url.pathname==='/api/terrain-grid'&&req.method==='GET'){
        const params=url.searchParams,box=watchGridBox(params);
        const optIn=name=>{const v=params.getAll(name);if(v.length&&(v.length!==1||v[0]!=='1'))throw Error('Invalid terrain mode.');return v.length===1;};
        return json(res,200,await watchGrid(box,optIn('adaptive'),optIn('paths')));}
      // One point's ground elevation (lidar where surveyed), for a waypoint's page.
      if(url.pathname==='/api/elevation-point'&&req.method==='GET'){const q=k=>url.searchParams.get(k)?.trim()?Number(url.searchParams.get(k)):NaN,p={lat:q('lat'),lng:q('lng')};if(!validCoordinate(p))throw Error('Invalid location.');const v=await terrain.sample(p);return json(res,200,{elevation:v.value,lidar:v.lidar});}
      const vector=url.pathname.match(/^\/api\/basemap\/(\d+)\/(\d+)\/(\d+)\.mvt$/);
      if(vector&&req.method==='GET'){const [z,x,y]=vector.slice(1).map(Number);if(z>15||x>=2**z||y>=2**z)throw Error('Invalid basemap tile.');
        if(!basemapURL)throw Object.assign(Error('The vector basemap is not set up on this server.'),{status:503});
        const gone=new AbortController(),drop=()=>gone.abort();res.once('close',drop);
        const t=await basemapTile(z,x,y,gone.signal).catch(()=>({status:502})).finally(()=>res.off('close',drop));if(res.destroyed)return;
        // Empty sea or outside the lower 48: no tile, and the map simply draws nothing there.
        if(t.status===204||t.status===404)return mapTile(req,res,204,null,tileAge(86400,86400));
        if(t.status!==200)throw Object.assign(Error('The vector basemap is starting or unavailable.'),{status:503});
        return mapTile(req,res,200,t.body,tileAge(86400,86400),{'Content-Type':'application/x-protobuf',...(t.encoding?{'Content-Encoding':t.encoding}:{})});}
      // The trail layer: every trail once, in the 2D map and the 3D view (empty outside the trail service's regions).
      if(url.pathname==='/api/trails/outline.json'&&req.method==='GET')return mapTile(req,res,200,JSON.stringify(await trailTiles.outline()),tileAge(600,600),{'Content-Type':'application/json'});
      const trailTile=url.pathname.match(/^\/api\/trails\/(\d+)\/(\d+)\/(\d+)\.mvt$/);
      if(trailTile&&req.method==='GET'){const [z,x,y]=trailTile.slice(1).map(Number);if(z>22||x>=2**z||y>=2**z)throw Error('Invalid trail tile.');
        const body=await trailTiles.tile(z,x,y).catch(()=>undefined);
        if(body===undefined)throw Object.assign(Error('The trail layer is starting or unavailable.'),{status:503});
        if(!body)return mapTile(req,res,204,null,tileAge(3600,3600));
        return mapTile(req,res,200,body,tileAge(3600,3600),{'Content-Type':'application/x-protobuf','Content-Encoding':'gzip'});}
      const asset=url.pathname.startsWith('/api/basemap-assets/')&&req.method==='GET'?assetPath(url.pathname.slice(20)):undefined;
      if(asset===null)throw Object.assign(Error('Not found.'),{status:404});
      if(asset){const a=await basemapAssets.get(asset);return mapTile(req,res,200,a.body,asset.startsWith('sprites/v4/')?'max-age=31536000, immutable':tileAge(2592000,86400),{'Content-Type':a.type});}
      const aerial=url.pathname.match(/^\/api\/imagery-tile\/(\d+)\/(\d+)\/(\d+)\.webp$/);
      // No NAIP here (outside the lower 48): a cacheable 404, and the map shows its global imagery instead.
      if(aerial&&req.method==='GET'){const [z,x,y]=aerial.slice(1).map(Number),tile=await imagery.tile(z,x,y);if(!tile){res.writeHead(404,{'Cache-Control':'private, max-age=604800'});return res.end();}return mapTile(req,res,200,tile.body,tileAge(604800,86400),{'Content-Type':tile.type});}
      // Dated Sentinel-2 imagery: /api/season-tile/<window>/z/x/y.webp (public/season-window.js). Where the window has no
      // clear scene, a cacheable 404 and the base map shows through.
      const dated=url.pathname.match(/^\/api\/season-tile\/((?:season|recent)-\d{4}-\d{2}-\d{2})\/(\d+)\/(\d+)\/(\d+)\.webp$/);
      if(dated&&req.method==='GET'){const [z,x,y]=dated.slice(2).map(Number),tile=await season.tile(z,x,y,dated[1]);if(!tile){res.writeHead(404,{'Cache-Control':'private, max-age=604800'});return res.end();}return mapTile(req,res,200,tile.body,tileAge(604800,86400),{'Content-Type':tile.type});}
      // Usual snow cover around a hike date (lib/snow.mjs), painted onto the aerial photos by public/snow.js. Never seen
      // clearly: 204, which the map shows as unknown; a failure is an error, never "no snow".
      const snowy=url.pathname.match(/^\/api\/snow-tile\/(season-\d{4}-\d{2}-\d{2})\/(\d+)\/(\d+)\/(\d+)\.png$/);
      if(snowy&&req.method==='GET'){const [z,x,y]=snowy.slice(2).map(Number),body=await snow.tile(snowy[1],z,x,y);return body?mapTile(req,res,200,body,tileAge(2592000,2592000),{'Content-Type':'image/png'}):mapTile(req,res,204,null,tileAge(86400,86400));}
      // /512/ before the tile: one 512-px tile (its four children joined) for a quarter of the requests.
      const tile=url.pathname.match(/^\/api\/terrain-tile\/(512\/)?(\d+)\/(\d+)\/(\d+)\.png$/);
      if(tile&&req.method==='GET'){if(res.destroyed)return;const big=!!tile[1],[z,x,y]=tile.slice(2).map(Number),controller=new AbortController(),close=()=>controller.abort();
        res.once('close',close);let result;try{const patience=url.searchParams.has('wait')?Infinity:350;// ?wait (offline packs): the real tile, however long it takes to cut
        result=await (big?terrain.tile512(z,x,y,controller.signal,{patience}):terrain.tileInfo(z,x,y,controller.signal,{patience}));}catch(e){if(res.destroyed)return;throw e;}finally{res.off('close',close);}
        if(res.destroyed)return;const {bytes,source}=result;
        // A stand-in tile (the cluster was unreachable) is kept briefly, so the lidar version replaces it soon.
        const stopgap=source==='retry'||source==='pending'||(source==='model'&&terrain.lidar.length&&z+(big?1:0)>=LIDAR_MIN);
        // 'pending': the lidar for this tile is being cut right now (a first visit's cut takes about half a second), so the
        // stand-in is asked for again in 2 s.
        // Any other stand-in ('retry': a source could not be read; 'model': the cluster did not answer) is asked again in
        // 5 s: a brief network blip otherwise held every tile it touched for the whole wait, then answered them all at once.
        return mapTile(req,res,200,bytes,source==='pending'?'max-age=2':stopgap?'max-age=5':tileAge(2592000,86400),{'Content-Type':'image/png','X-Terrain-Mended':'1',...(stopgap?{'X-Terrain-Stopgap':'1'}:{})});}
      // Named lakes in an area or around a point; q narrows them by name ('lake'/'lakes' alone: all of them). At most 300.
      if(url.pathname==='/api/lakes'&&req.method==='GET'){const {q,box}=lakesQuery(url.searchParams);if(!lakes)return json(res,200,{lakes:[]});
        const want=normalizeName(q),all=/^(lakes?|ponds?|reservoirs?)$/.test(want),list=(await lakes.within(box)).filter(l=>!want||all||normalizeName(l.name).includes(want));
        return json(res,200,{lakes:list.slice(0,300)});}
      if(url.pathname==='/api/trails/route'&&req.method==='GET')return json(res,200,await trailRouteFor(url.searchParams));
      if(url.pathname==='/api/search/suggest'&&req.method==='GET')return json(res,200,await suggestPlaces(url.searchParams,{recgov,wilderness,geocode:geocodeSuggest,trails:trailNames}));
      if(url.pathname==='/api/search'&&req.method==='GET'){const q=url.searchParams.get('q')?.trim();if(!q||q.length>100)throw Error('Enter a place name (100 characters maximum).');const upstream=new URL('https://geocoding-api.open-meteo.com/v1/search');upstream.search=new URLSearchParams({name:q,count:'8',language:'en',format:'json'});return json(res,200,await external(upstream,86400000));}
      if(url.pathname==='/api/elevation-weather/pack'&&req.method==='POST')return json(res,200,await packForecast(getElevationWeather,await body(req),()=>res.destroyed));
      if(url.pathname==='/api/elevation-weather/grid'&&req.method==='POST')return json(res,200,await weatherGrid(getElevationWeather,await body(req),()=>res.destroyed));
      if(url.pathname==='/api/elevation-weather'&&req.method==='POST')return json(res,200,await waypointWeather(getElevationWeather,await body(req),()=>res.destroyed));
      if(url.pathname==='/api/elevation-weather'&&req.method==='GET'){
        const q=url.searchParams,num=k=>q.get(k)?.trim()?Number(q.get(k)):NaN;
        return json(res,200,await getElevationWeather(num('lat'),num('lng'),q.has('elevationMeters')?num('elevationMeters'):undefined,q.get('time')??undefined));
      }
      if(['/api/weather','/api/air-quality'].includes(url.pathname)&&req.method==='GET'){const lat=Number(url.searchParams.get('lat')),lng=Number(url.searchParams.get('lng'));if(!url.searchParams.has('lat')||!url.searchParams.has('lng')||!validCoordinate({lat,lng}))throw Error('Invalid forecast location.');const air=url.pathname==='/api/air-quality';if(!air&&inNwsRegion(lat,lng)){try{return json(res,200,{...(await nwsWeather(lat,lng,external)),fetchedAt:new Date().toISOString()});}catch{}}const upstream=new URL(air?'https://air-quality-api.open-meteo.com/v1/air-quality':'https://api.open-meteo.com/v1/forecast');upstream.search=new URLSearchParams(air?{latitude:lat.toFixed(3),longitude:lng.toFixed(3),current:'us_aqi,pm2_5,pm10',timezone:'auto'}:{latitude:lat.toFixed(3),longitude:lng.toFixed(3),current:'temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m',hourly:'temperature_2m,precipitation_probability,wind_speed_10m,wind_direction_10m,wind_gusts_10m',daily:'temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset',forecast_days:'7',timezone:'auto'});return json(res,200,{...(await external(upstream)),source:'Open-Meteo',fetchedAt:new Date().toISOString()});}
      if(req.method==='GET'&&url.pathname==='/api/poi')return json(res,200,await poiInfo(url.searchParams));
      // The permits a planned route likely needs (lib/permits.mjs). The route stays on this server.
      // Live permit availability for one permit and month (Recreation.gov's undocumented feed; lib/permit-availability.mjs).
      // An entrance code narrows it to that entrance. No answer (unsupported permit, feed down): an empty object.
      // An entrance's own page text (description, Need to know, the agency map) from the same feed, cached a day.
      if(url.pathname==='/api/permit-entrance'&&req.method==='GET'){const g=await permitAvailability.guide(url.searchParams.get('permit')||'',url.searchParams.get('code')||'');return json(res,200,g||{});}
      if(url.pathname==='/api/permit-availability'&&req.method==='GET'){const q=k=>url.searchParams.get(k)||'',month=await permitAvailability.month(q('permit'),q('month'));
        const code=q('entrance');const entrances=month&&code?Object.fromEntries(Object.entries(month.entrances).filter(([c])=>c===code)):month?.entrances;
        return json(res,200,month?{checkedAt:month.checkedAt,entrances,released:month.released??null,quota:!!month.quota}:{});}
      // The iPhone's push address for this person, and the full permit dates to watch on their saved routes.
      if(url.pathname==='/api/push-token'&&req.method==='POST'){const v=await body(req);permitWatcher.setToken(owner,v?.token,v?.env);return json(res,200,{ok:true});}
      if(url.pathname==='/api/permit-watch'&&req.method==='PUT'){const v=await body(req);
        if(!await permitWatcher.watch(owner,v||{}))return json(res,404,{error:'Route not found.'});
        return json(res,200,{ok:true,watching:permitWatcher.watching(owner,v||{})});}
      if(url.pathname==='/api/permit-watch'&&req.method==='DELETE'){permitWatcher.unwatch(owner,url.searchParams.get('route')||'');return json(res,200,{ok:true});}
      if(url.pathname==='/api/permit-check'&&req.method==='POST'){const input=await body(req);
        const pts=Array.isArray(input?.points)?input.points:[];
        if(pts.length<1||pts.length>3000||!pts.every(validCoordinate))return json(res,400,{error:'Give the route as 1 to 3000 points.'});
        const fields=permitFields(input),nearby=await permits.nearby(new URLSearchParams({lat:pts[0].lat,lng:pts[0].lng,radius:3})).catch(()=>null);
        return json(res,200,permitCheck({...fields,points:pts.map(p=>({lat:p.lat,lng:p.lng})),overnight:input.overnight===true},{wilderness,recgov,nearby}));}
      if(req.method==='GET'&&url.pathname==='/api/permits/entrances')return json(res,200,await permits.nearby(url.searchParams));
      if(req.method==='GET'&&url.pathname.startsWith('/api/permits/entrances/'))return json(res,200,await permits.detail(url.pathname.slice('/api/permits/entrances/'.length)));
      if(req.method==='GET'&&url.pathname==='/api/permits/demand')return json(res,200,permits.demand(url.searchParams));
      // Share file indexes and the live gauge cache between map and route requests.
      if(url.pathname==='/api/water-sources'&&req.method==='GET'){
        const box=Object.fromEntries(['west','south','east','north'].map(key=>[key,Number(url.searchParams.get(key)?.trim()||NaN)]));
        return json(res,200,await waterIn(networks,box,{...waterData,zoom:Number(url.searchParams.get('zoom')??Infinity),sources:pickSources(url.searchParams.get('sources'))}));
      }
      if(url.pathname==='/api/water-along'&&req.method==='POST'){
        const v=await body(req);
        if(!Array.isArray(v?.points)||v.points.length>100000||v.points.some(p=>!validCoordinate(p)))throw Error('Invalid route coordinates.');
        return json(res,200,await waterAlong(networks,v.points,{...waterData,sources:pickSources(v.sources)}));
      }
      if(url.pathname==='/api/recgov'&&req.method==='GET')return json(res,200,recgov.within(['west','south','east','north'].map(k=>url.searchParams.get(k)),url.searchParams.get('kinds')));
      if(url.pathname==='/api/fires'&&req.method==='GET'){const bounds=['west','south','east','north'].map(k=>url.searchParams.get(k)?.trim()?Number(url.searchParams.get(k)):NaN);if(bounds.some(x=>!Number.isFinite(x))||bounds[0]<-180||bounds[2]>180||bounds[1]<-90||bounds[3]>90||bounds[2]-bounds[0]>2||bounds[3]-bounds[1]>2||bounds[2]<=bounds[0]||bounds[3]<=bounds[1])throw Error('Zoom in to load fire perimeters.');const upstream=new URL('https://services3.arcgis.com/T4QMspbfLg3qTGWY/ArcGIS/rest/services/WFIGS_Interagency_Perimeters/FeatureServer/0/query');upstream.search=new URLSearchParams({where:'1=1',geometry:bounds.join(','),geometryType:'esriGeometryEnvelope',inSR:'4326',spatialRel:'esriSpatialRelIntersects',outFields:'poly_IncidentName,poly_DateCurrent,poly_GISAcres',outSR:'4326',f:'geojson',resultRecordCount:'200',maxAllowableOffset:'0.0001'});const result=await external(upstream,900000);if(result.error)throw Error('Fire perimeter provider is unavailable.');return json(res,200,{...result,fetchedAt:new Date().toISOString(),source:'NIFC / WFIGS; may be delayed or incomplete'});}
      // Co-editing a route someone shared with you for editing. Every request checks the live grant, so a revoke,
      // a change to view-only, the owner leaving or the route being deleted ends access at once. Anything that is not
      // the caller's current edit grant is "Not found", never a hint that the route exists.
      const collab=url.pathname.match(/^\/api\/collab\/([0-9a-f]{24})(?:\/(edits|live|presence|proposal))?$/);
      if(collab){
        const g=authMode==='tailscale'?grants.editGrant(collab[1],owner,allowedLogins,['edit','suggest']):null;
        if(!g)return json(res,404,{error:'This route is no longer shared with you for editing.'});
        if(collab[2]==='edits')return g.level!=='edit'?json(res,404,{error:'Not found.'}):req.method==='GET'?json(res,200,editHistory(g.owner,g.id)):json(res,405,{error:'Use GET.'});
        const row=()=>db.prepare("SELECT updated,body FROM documents WHERE owner=? AND kind='routes' AND id=?").get(g.owner,g.id);
        const shared=doc=>({...doc,sharedBy:g.owner,sharedByName:people.name(g.owner),grantId:g.grantId,...(g.level==='edit'?{canEdit:true}:{canSuggest:true}),...(doc.editedBy?{editedByName:people.name(doc.editedBy)}:{})});
        if(collab[2]==='proposal')return await proposalRoute(req,res,g,owner,row,shared,()=>grants.editGrant(collab[1],owner,allowedLogins,['suggest']));
        if(collab[2])return await liveRoute(req,res,url,roomOf(g.owner,g.id),owner,()=>!!grants.editGrant(collab[1],owner,allowedLogins,['edit','suggest']),()=>row().updated);
        // Someone who may suggest also gets their own suggestion back, to keep working on it.
        if(req.method==='GET'){const r=row(),mine=g.level==='suggest'?proposals.get(g.owner,g.id,owner):null;return json(res,200,{...shared(JSON.parse(r.body)),...(mine?{proposal:mine}:{})});}
        if(req.method!=='PUT')return json(res,405,{error:'Only the owner can delete or share this route.'});
        if(g.level!=='edit')return json(res,403,{error:'You can suggest changes to this route; its owner accepts them.'});
        const payload=await body(req);
        // Reading the body waited: check the grant again, so a revoke or delete that arrived meanwhile wins.
        if(!grants.editGrant(collab[1],owner,allowedLogins))return json(res,404,{error:'This route is no longer shared with you for editing.'});
        if(typeof payload?.baseUpdatedAt!=='string')throw Error('Open the latest version of this route before saving.');
        const existing=row(),stored=JSON.parse(existing.body),value=keepRouting(validateDocument(payload,false),stored);checkNewGaps(value,stored);
        // The owner keeps the folder (moving it could change who else can see it) and whether it is a draft.
        // Validated again so the fields are in the same order as an owner's save (the unchanged-save check compares JSON).
        let next=stampAuthors({...validateDocument({...value,folder:stored.folder||'',draft:stored.draft===true},false),id:g.id},stored,owner);
        // A save from an older version may carry older copies of others' lines: that is a conflict to merge, not a refusal.
        try{next=stampLines(next,stored,owner,false);}catch(e){if(payload.baseUpdatedAt!==existing.updated)return json(res,409,{error:`${people.name(stored.editedBy||g.owner)} changed this route since you opened it.`,conflict:true,current:shared(stored)});throw e;}
        const {updatedAt:_u,editedBy:_e,...before}=stored;
        if(JSON.stringify(before)===JSON.stringify(next))return json(res,200,shared({...stored,updatedAt:existing.updated}));
        if(payload.baseUpdatedAt!==existing.updated)return json(res,409,{error:`${people.name(stored.editedBy||g.owner)} changed this route since you opened it.`,conflict:true,current:shared(stored)});
        const last=Date.parse(existing.updated),updatedAt=new Date(Math.max(Date.now(),Number.isFinite(last)?last+1:0)).toISOString(),doc={...next,updatedAt,editedBy:owner};
        // Compare-and-set on the version just checked: a save that raced in between is reported, never overwritten.
        db.exec('BEGIN IMMEDIATE');let saved;
        try{saved=db.prepare("UPDATE documents SET body=?,updated=? WHERE owner=? AND kind='routes' AND id=? AND updated=?").run(JSON.stringify(doc),updatedAt,g.owner,g.id,existing.updated).changes;
          if(saved)routeEdits.add(g.owner,g.id,owner,updatedAt,doc.distance);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}
        if(!saved)return json(res,409,{error:'This route changed while saving. Try again.',conflict:true,current:shared(JSON.parse(row().body))});
        announce(g.owner,g.id,payload,owner,updatedAt);
        terrain.prefetch(doc.points).catch(()=>{});wantSoon();
        return json(res,200,shared(doc));
      }
      // Suggestions on your own route: GET lists them; POST …/<person>/decline {keys} declines sections; DELETE …/<person>
      // dismisses theirs. Only from people who may still suggest on it (a revoke ends theirs too).
      if(url.pathname==='/api/route-activity'){if(req.method!=='GET')return json(res,405,{error:'Use GET.'});const rev=activityRevision.get(),hit=activityCache.get(owner);
        if(hit?.local===rev.local&&hit.external===rev.external)return json(res,200,hit.value);
        const out=new Map();
        for(const p of proposals.all(owner)){if(!grants.canSuggest(owner,p.id,p.author))continue;
          const row=db.prepare("SELECT body FROM documents WHERE owner=? AND kind='routes' AND id=?").get(owner,p.id),count=openCount(p,row&&JSON.parse(row.body));if(!count)continue;
          const r=out.get(p.id)||{id:p.id,count:0,people:[]};r.count+=count;r.people.push({login:p.author,name:people.name(p.author),color:people.color(p.author),count});out.set(p.id,r);}
        const value=[...out.values()];
        activityCache.delete(owner);activityCache.set(owner,{...rev,value});if(activityCache.size>128)activityCache.delete(activityCache.keys().next().value);
        return json(res,200,value);}
      const routeSuggest=url.pathname.match(/^\/api\/routes\/([a-zA-Z0-9_-]{1,100})\/proposals(?:\/([^/]{1,200})(\/decline)?)?$/);
      if(routeSuggest){const rid=routeSuggest[1],author=routeSuggest[2]&&(()=>{try{return decodeURIComponent(routeSuggest[2]).toLowerCase();}catch{throw Error('Invalid person.');}})();
        if(!db.prepare("SELECT 1 FROM documents WHERE owner=? AND kind='routes' AND id=?").get(owner,rid))return json(res,404,{error:'Not found.'});
        const current=()=>proposals.list(owner,rid).filter(p=>grants.canSuggest(owner,rid,p.author)).map(p=>({...p,authorName:people.name(p.author),color:people.color(p.author)}));
        if(!author)return req.method==='GET'?json(res,200,current()):json(res,405,{error:'Use GET.'});
        if(routeSuggest[3]){if(req.method!=='POST')return json(res,405,{error:'Use POST.'});const v=await body(req);
          if(!Array.isArray(v?.keys)||v.keys.length>200||v.keys.some(k=>typeof k!=='string'||!/^[0-9a-z]{1,16}$/.test(k)))throw Error('Invalid sections.');
          if(!proposals.decline(owner,rid,author,v.keys))return json(res,404,{error:'No suggestion from them.'});}
        // ?updated=<version>: clear only the suggestion as the owner's page saw it (done with), never a newer one sent since.
        else if(req.method==='DELETE')proposals.remove(owner,rid,author,url.searchParams.get('updated')??undefined);
        else return json(res,405,{error:'Use DELETE.'});
        live.broadcast(roomOf(owner,rid),'proposal',{author,authorName:people.name(author),by:owner},owner);nudge(owner);
        return json(res,200,current());}
      const privateNote=url.pathname.match(/^\/api\/routes\/([a-zA-Z0-9_-]{1,100})\/permit-notes\/([a-zA-Z0-9_-]{1,96})$/);
      if(privateNote){
        if(!['GET','PUT'].includes(req.method))return json(res,405,{error:'Use GET or PUT.'});
        const v=req.method==='PUT'?await body(req):null,[,rid,permit]=privateNote;
        if(!db.prepare("SELECT 1 FROM documents WHERE owner=? AND id=? AND kind='routes'").get(owner,rid))return json(res,404,{error:'Route not found.'});
        const note=db.prepare('SELECT status,confirmation,version FROM permit_notes WHERE owner=? AND route=? AND permit=?').get(owner,rid,permit)||{status:'',confirmation:'',version:0};
        if(req.method==='GET')return json(res,200,note);
        if(!v||!['','Applied','Claimed','Printed'].includes(v.status)||typeof v.confirmation!=='string'||v.confirmation.length>120||/[\u0000-\u001f\u007f]/.test(v.confirmation)||
          !Number.isSafeInteger(v.version)||v.version<0||Object.keys(v).some(k=>!['status','confirmation','version'].includes(k)))throw Error('Invalid private permit note.');
        if(note.version!==v.version)return json(res,409,{error:'The private note changed. Reopen it to load the latest version.'});
        const next={status:v.status,confirmation:v.confirmation.trim(),version:v.version+1};
        db.prepare('INSERT OR REPLACE INTO permit_notes VALUES(?,?,?,?,?,?)').run(owner,rid,permit,next.status,next.confirmation,next.version);
        return json(res,200,next);}
      const ownRoute=url.pathname.match(/^\/api\/routes\/([a-zA-Z0-9_-]{1,100})\/(edits|live|presence)$/);
      if(ownRoute){const rid=ownRoute[1],has=()=>db.prepare("SELECT updated FROM documents WHERE owner=? AND kind='routes' AND id=?").get(owner,rid);
        if(!has())return json(res,404,{error:'Not found.'});
        if(ownRoute[2]==='edits')return req.method==='GET'?json(res,200,editHistory(owner,rid)):json(res,405,{error:'Use GET.'});
        return await liveRoute(req,res,url,roomOf(owner,rid),owner,()=>!!has(),()=>has().updated);}
      const match=url.pathname.match(/^\/api\/(routes|activities|markups)(?:\/([a-zA-Z0-9_-]{1,100}))?$/);
      // An id of undefined/null is a client bug (an unsaved item), never a real document.
      if(match&&/^(undefined|null)$/.test(match[2]||''))return json(res,400,{error:'Invalid id.'});
      if(!match)return json(res,404,{error:'Not found.'});
      const [,kind,id]=match;
      if(req.method==='GET') {
        const rev=libraryRevision.get(owner,kind),etag=`"${createHmac('sha256',boot).update(`${owner}\n${kind}\n${rev.key}`).digest('hex').slice(0,24)}"`;
        if(req.headers['if-none-match']===etag){res.writeHead(304,{'Cache-Control':'private, no-cache',ETag:etag,'Vary':'Accept-Encoding'});return res.end();}
        if(id){const row=db.prepare('SELECT body FROM documents WHERE owner=? AND kind=? AND id=?').get(owner,kind,id);return row?json(res,200,null,{raw:row.body,etag}):json(res,404,{error:'Not found.'});}
        // ?index=1 lists only each item's id and version, so a client that keeps copies downloads just new or changed items.
        // Name and point count let a phone recognise its own copies (and edits made here: a rename or a trim). Reading
        // them parses every body, so the answer is kept until the library changes.
        if(url.searchParams.get('index')==='1'){const key=rev.key,slot=owner+'\n'+kind;let hit=indexCache.get(slot);
          if(hit?.key!==key){hit={key,raw:JSON.stringify(db.prepare("SELECT id,updated,json_extract(body,'$.name') AS name,json_array_length(body,'$.points') AS points,json_extract(body,'$.trimmedAt') AS trimmedAt,json_extract(body,'$.watchTrack') AS watchTrack FROM documents WHERE owner=? AND kind=? AND json_valid(body) ORDER BY updated DESC").all(owner,kind).map(r=>({id:r.id,updatedAt:r.updated,name:r.name,points:r.points,...(r.trimmedAt?{trimmedAt:r.trimmedAt}:{}),...(r.watchTrack?{watchTrack:r.watchTrack}:{})})))};
            indexCache.delete(slot);if(indexCache.size>=192)indexCache.delete(indexCache.keys().next().value);indexCache.set(slot,hit);}
          return json(res,200,null,{raw:hit.raw,etag});}
        // Concurrent clients share the stored JSON and gzip for this owner's revision. Bound retained memory.
        const slot=owner+'\n'+kind;let entry=lists.get(slot);
        if(entry?.etag!==etag){entry={etag,raw:Buffer.from('['+db.prepare('SELECT body FROM documents WHERE owner=? AND kind=? AND json_valid(body) ORDER BY updated DESC').all(owner,kind).map(x=>x.body).join(',')+']')};
          lists.delete(slot);if(entry.raw.length<=4e6)lists.set(slot,entry,entry.raw.length);}
        return json(res,200,null,{entry,etag});
      }
      if((req.method==='PUT' && id)||(req.method==='POST'&&!id)) {
        const payload=await body(req),value=kind==='markups'?validateMarkup(payload):validateDocument(payload,kind==='activities');
        // A browser can switch accounts between checking its session and sending the recording.
        if(kind==='activities'&&Object.hasOwn(payload,'recordedBy')&&payload.recordedBy!==(identity?.login.toLowerCase()??''))
          return json(res,403,{error:`This recording belongs to ${payload.recordedBy||'the local account'}. Switch back to upload it.`});
        // Terrain outages must never prevent saving a recording. Missing heights can be filled on detail or retry.
        if(kind==='activities')try{await fillHikeTerrain(value,terrain);}catch{}
        // A new Watch or Health hike: its brief GPS drop-outs are filled before it is stored.
        if(kind==='activities'&&value.source!=='ios'&&!db.prepare('SELECT 1 FROM documents WHERE owner=? AND id=?').get(owner,id||''))try{const filled=await fillBlips(owner,value);if(filled!==value){for(const k of Object.keys(value))if(!(k in filled))delete value[k];Object.assign(value,filled);}}catch{}
        const docId=id||randomBytes(12).toString('hex');
        const existing=db.prepare('SELECT kind,updated,body FROM documents WHERE owner=? AND id=?').get(owner,docId);
        if(!existing&&Object.hasOwn(payload,'baseUpdatedAt'))return json(res,409,{error:'This item was deleted.',conflict:true,deleted:true});
        if(existing&&existing.kind!==kind) return json(res,409,{error:'ID already belongs to another resource.'});
        if(kind==='routes'){const before=existing?JSON.parse(existing.body):null;keepRouting(value,before);checkNewGaps(value,before);stampAuthors(value,before,owner,existing&&Array.isArray(payload.acceptedFrom)?proposals.list(owner,docId).filter(p=>payload.acceptedFrom.includes(p.author)&&grants.canSuggest(owner,docId,p.author)):[]);
          try{stampLines(value,before,owner,true);}catch(e){if(existing&&typeof payload.baseUpdatedAt==='string'&&payload.baseUpdatedAt!==existing.updated)return json(res,409,{error:'This item changed on another device since you opened it.',conflict:true,current:before});throw e;}}
        const create=payload.createId;
        if(create!==undefined){
          if(!id||typeof create!=='string'||!/^[a-zA-Z0-9_-]{1,100}$/.test(create)||Object.hasOwn(payload,'baseUpdatedAt'))throw Error('Invalid create operation.');
          const receipt=db.prepare('SELECT operation,updated FROM document_creates WHERE owner=? AND id=?').get(owner,id);
          if(receipt&&!existing)return json(res,409,{error:'This item was deleted.',conflict:true,deleted:true});
          if(existing){
            const current=JSON.parse(existing.body);
            if(receipt?.operation!==create||!receipt.updated)return json(res,409,{error:'This ID is already in use.',conflict:true,current});
            // The editor can apply later local edits against the original version, even if another device has edited it.
            return json(res,200,{...current,createVersion:receipt.updated});
          }
        }
        // A stable recording id creates once. A retry after a lost reply keeps later edits on the server.
        if(existing&&kind==='activities'&&typeof payload.baseUpdatedAt!=='string')return json(res,200,null,{raw:existing.body});
        // Optional optimistic concurrency: a client that loaded a version says so,
        // and an edit made elsewhere since then is reported instead of overwritten.
        if(existing){const parsed=JSON.parse(existing.body),{updatedAt:_,editedBy:_e,...stored}=parsed;if(JSON.stringify(stored)===JSON.stringify({...value,id:docId}))return json(res,200,{...parsed,updatedAt:existing.updated});}
        // A route others may be editing is only ever saved against the version it was opened at: a save that names no
        // version (an older client) could otherwise overwrite their work unseen.
        if(existing&&kind==='routes'&&typeof payload.baseUpdatedAt!=='string'&&grants.hasEditors(owner,docId))
          return json(res,409,{error:'People you share this route with can edit it. Open its latest version before saving.',conflict:true,current:JSON.parse(existing.body)});
        if(existing&&typeof payload.baseUpdatedAt==='string'&&payload.baseUpdatedAt!==existing.updated){const current=JSON.parse(existing.body);
          return json(res,409,{error:current.editedBy&&current.editedBy!==owner?`${people.name(current.editedBy)} changed this route since you opened it.`:'This item changed on another device since you opened it.',conflict:true,current});}
        // updatedAt doubles as the version for conflict checks, so it must strictly increase.
        const now=Date.now(),last=existing?Date.parse(existing.updated):0,updatedAt=new Date(Math.max(now,Number.isFinite(last)?last+1:0)).toISOString(), doc={...value,id:docId,updatedAt,...(kind==='routes'?{editedBy:owner}:{})};
        db.exec('BEGIN IMMEDIATE');
        try{if(create)db.prepare('INSERT INTO document_creates VALUES (?,?,?,?)').run(owner,id,create,updatedAt);
          db.prepare(`INSERT INTO documents (owner,id,kind,body,updated) VALUES (?,?,?,?,?)${create?'':' ON CONFLICT(owner,id) DO UPDATE SET body=excluded.body,updated=excluded.updated'}`).run(owner,docId,kind,JSON.stringify(doc),updatedAt);
          if(kind==='routes')routeEdits.add(owner,docId,owner,updatedAt,doc.distance);db.exec('COMMIT');}
        catch(e){db.exec('ROLLBACK');throw e;}
        if(kind==='routes'){announce(owner,docId,payload,owner,updatedAt);if(proposals.list(owner,docId).some(p=>grants.canSuggest(owner,docId,p.author)))nudge(owner);}
        if(kind!=='markups')terrain.prefetch(doc.points).catch(()=>{});if(kind==='routes')snow.prefetch(doc.points,doc.startTime).catch(()=>{});wantSoon();
        return json(res,200,doc);
      }
      // One transaction: an item that went must never leave a grant or link behind to reopen to a later item with its id.
      if(req.method==='DELETE'&&id){db.exec('BEGIN IMMEDIATE');try{db.prepare('DELETE FROM documents WHERE owner=? AND kind=? AND id=?').run(owner,kind,id);grants.forgetItem(owner,kind,id);shares.forgetItem(owner,kind,id);if(kind==='routes'){routeEdits.forget(owner,id);proposals.forget(owner,id);}db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}
        if(kind==='routes'){nudge(owner);live.end(roomOf(owner,id),'deleted');wantSoon();}return json(res,200,{ok:true});}
      return json(res,405,{error:'Method not allowed.'});
    }
    if(!['GET','HEAD'].includes(req.method)){res.writeHead(405);return res.end();}
    let path;try{path=url.pathname==='/'?'/index.html':decodeURIComponent(url.pathname);}catch{res.writeHead(400);return res.end();}
    if(req.viaPublic&&!publicUser&&!['/sw.js','/manifest.webmanifest','/icon.svg'].includes(url.pathname)){
      if(extname(path)&&extname(path).toLowerCase()!=='.html')return json(res,401,{error:'Sign in with Google.'});
      res.writeHead(302,{Location:'/welcome?return='+encodeURIComponent(safeReturn(req.url)),'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
      return res.end();
    }
    // Browser libraries straight from node_modules (no bundler): URL prefix → package folder.
    const mounts={'/zones/':'node_modules/@photostructure/tz-lookup','/vendor/':'node_modules/leaflet/dist','/maplibre/':'node_modules/maplibre-gl/dist','/protomaps/':'node_modules/@protomaps/basemaps/dist/esm','/contour/':'node_modules/maplibre-contour/dist'};
    const mount=Object.keys(mounts).find(m=>path.startsWith(m)),base=resolve(root,mount?mounts[mount]:'public');
    const file=resolve(base,'.'+(mount?path.slice(mount.length-1):path));
    if(!file.startsWith(base+'/')) {res.writeHead(403);return res.end();}
    // Still revalidated on every load (deploys show up immediately), but an unchanged file now answers 304 and text is gzipped once per version.
    try{
      const info=await stat(file);if(!info.isFile())throw Error();
      const etag=`W/"${info.size.toString(36)}-${Math.round(info.mtimeMs).toString(36)}"`,type=mime[extname(file)]||'application/octet-stream',headers={'Content-Type':type,'Cache-Control':'no-cache',ETag:etag,'Vary':'Accept-Encoding'};
      if(req.headers['if-none-match']===etag){res.writeHead(304,headers);return res.end();}
      let entry=staticCache.get(file);
      if(entry?.etag!==etag){entry={etag,read:readFile(file)};if(info.size<=3e6){if(staticCache.size>=256)staticCache.delete(staticCache.keys().next().value);staticCache.set(file,entry);}}
      try{entry.raw??=await entry.read;}catch(e){if(staticCache.get(file)===entry)staticCache.delete(file);throw e;}let content=entry.raw;
      if(content.length>=1024&&compressible.test(type)){
        const br=encodingQuality(req,'br'),gzip=encodingQuality(req,'gzip');
        if(br>0&&br>=gzip){
          entry.br??=brotli(entry.raw,{params:{[zlibConstants.BROTLI_PARAM_QUALITY]:5}}).catch(e=>{delete entry.br;throw e;});
          content=await entry.br;headers['Content-Encoding']='br';
        }else if(gzip>0){content=await zipped(entry);headers['Content-Encoding']='gzip';}
      }
      res.writeHead(200,headers);res.end(req.method==='HEAD'?undefined:content);
    }catch{if(res.headersSent)return res.destroy();res.writeHead(404);res.end('Not found');}
  }catch(e){
    // Messages written for the user are plain Errors. Anything else (a TypeError from malformed input, a SQLite or
    // filesystem error) is logged here and answered generically, so internals never reach the client.
    const expected=e?.constructor===Error&&typeof e.code!=='string';
    if(!expected)console.error(e);
    if(res.headersSent)return res.destroy();
    const failure=e?.constructor===Error&&!expected;
    json(res,e?.status||(failure?500:400),{error:expected?e.message:failure?'The server could not complete this request.':'Invalid request.'});
  }
};
// The route's map data in areas small enough for one cached download each (the same areas trail snapping uses).
const wayCache=new WeakMap();
function wayGeometry(net){let out=wayCache.get(net);if(out)return out;out=new Map();
  const nodes=new Map();for(const e of net.elements||[])if(e.type==='node')nodes.set(e.id,e);
  for(const e of net.elements||[])if(e.type==='way'){const c=e.nodes.map(id=>nodes.get(id)).filter(Boolean).map(n=>[n.lat,n.lon]);if(c.length>1)out.set(e.id,{coords:c,tunnel:/^(yes|building_passage|culvert)$/.test(e.tags?.tunnel||'')||e.tags?.covered==='yes'});}
  wayCache.set(net,out);return out;}
async function routeCrossings(points){
  const areas=[];let box=null;for(const p of points){const next=box?{s:Math.min(box.s,p.lat),n:Math.max(box.n,p.lat),w:Math.min(box.w,p.lng),e:Math.max(box.e,p.lng)}:{s:p.lat,n:p.lat,w:p.lng,e:p.lng};
  if(box&&((next.n-next.s)>.07||(next.e-next.w)>.07)){areas.push(box);box={s:p.lat,n:p.lat,w:p.lng,e:p.lng};}else box=next;}areas.push(box);
  const structures=new Map(),ways=new Map();let partial=areas.length>12;
  for(const a of areas.slice(0,12)){try{const net=await networks.get([{lat:a.s,lng:a.w},{lat:a.n,lng:a.e}]);for(const s of net.structures||[])structures.set(s.id,s);
    // Walkable ways near the track, for finding the passage it went through (see passages()); built once per area.
    for(const [id,w] of wayGeometry(net))if(!ways.has(id))ways.set(id,w);}catch{partial=true;}}
  const all=[...structures.values()];
  // Walkable tunnels are structures too (a path through a tunnel); they are passages as well.
  const walkTunnels=all.filter(s=>s.walk&&s.tunnel).map(s=>({coords:s.coords,tunnel:true}));
  return {crossings:passages(points,crossings(points,all),all,[...ways.values(),...walkTunnels]),partial};
}
// A promise someone forgot to catch is logged, not allowed to stop the server (and every open live stream with it).
process.on('unhandledRejection',e=>console.error('Unhandled rejection:',e));
// The proxies in front (Tailscale Serve, Caddy, cloudflared) keep idle connections longer than Node's 5 s default;
// closing first showed up as sporadic resets. Headers must be allowed a little longer than an idle connection.
const serve=h=>Object.assign(http.createServer(h),{keepAliveTimeout:65000,headersTimeout:66000});
const server=serve(handler);
if(google)serve((req,res)=>{req.viaPublic=true;return handler(req,res);}).listen(google.port,process.env.PROXY_HOST||'127.0.0.1',()=>console.log(`Route Crafter: Google listener :${google.port}`));
// The trusted reverse proxy's private listener: identity comes from caddyIdentity, never from Tailscale headers.
if(proxyPort)serve((req,res)=>{req.viaCaddy=true;return handler(req,res);}).listen(proxyPort,process.env.PROXY_HOST||'127.0.0.1',()=>console.log(`Route Crafter: Caddy listener :${proxyPort}`));

if(socketPath){
  if(existsSync(socketPath)){if(!lstatSync(socketPath).isSocket())throw Error('SOCKET_PATH is not a socket.');unlinkSync(socketPath);}
  server.listen(socketPath,()=>{chmodSync(socketPath,0o600);console.log(`Route Crafter: Unix socket ${socketPath} · authentication ${authMode}`);});
}else server.listen(Number(process.env.PORT||3000),process.env.HOST||'127.0.0.1',()=>console.log(`Route Crafter: http://${process.env.HOST||'127.0.0.1'}:${process.env.PORT||3000} · authentication ${authMode}`));
