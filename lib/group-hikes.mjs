import {fallbackName} from './people.mjs';
import {distance,walkedSegments,trackDistance,activityStats} from '../public/geo.js';
import {routeIndex,matchRoute} from '../public/nav.js';

// Use at most 300 original vertices, including both ends. Remember pause boundaries
// even when thinning skips a whole segment, so a pause never creates a matching line.
export function thinTrack(item){
  const segments=walkedSegments(item.points,item.pauses),n=segments.reduce((sum,s)=>sum+s.length,0);
  if(n<=300)return segments;
  const count=300,keep=new Set();
  for(let i=0;i<count;i++)keep.add(Math.round(i*(n-1)/(count-1)));
  let index=0;
  return segments.map(s=>s.filter(()=>keep.has(index++))).filter(s=>s.length);
}
function covered(points,segments){
  const indexes=segments.filter(s=>s.length>1).map(routeIndex),singles=segments.filter(s=>s.length===1).flat();
  let near=0;
  for(const p of points)if(indexes.some(i=>matchRoute(i,p).offRoute<=150)||singles.some(q=>distance([p,q])<=150))near++;
  return near/points.length>=0.6;
}
export function together(a,b){
  const startA=Date.parse(a.startedAt),endA=Date.parse(a.endedAt),startB=Date.parse(b.startedAt),endB=Date.parse(b.endedAt);
  const shorter=Math.min(endA-startA,endB-startB);
  if(!(shorter>0)||Math.min(endA,endB)-Math.max(startA,startB)<shorter/2)return false;
  if(distance([a.points[0],b.points[0]])>1000)return false;
  const aa=thinTrack(a),bb=thinTrack(b),ap=aa.flat(),bp=bb.flat();
  // The shorter hike (by distance, not by point count: thinning caps both at 300 points) must run along the longer
  // one, so someone who turned back early still counts. Within 10% of each other both must agree, so the answer
  // never depends on who asks.
  const da=trackDistance(a.points,a.pauses),db=trackDistance(b.points,b.pauses),close=Math.abs(da-db)<=0.1*Math.max(da,db);
  return close?covered(ap,bb)&&covered(bp,aa):da<db?covered(ap,bb):covered(bp,aa);
}

export class GroupHikes {
  constructor(db,grants){
    this.db=db;this.grants=grants;this.cache=new Map();
    db.exec(`CREATE TABLE IF NOT EXISTS member_settings (login TEXT PRIMARY KEY, group_hikes INTEGER NOT NULL DEFAULT 0 CHECK(group_hikes IN (0,1)));
      CREATE TABLE IF NOT EXISTS group_hike_revisions (login TEXT PRIMARY KEY, revision INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS documents_activity_times ON documents (owner,julianday(json_extract(body,'$.startedAt')),julianday(json_extract(body,'$.endedAt'))) WHERE kind='activities' AND json_valid(body);
      CREATE TRIGGER IF NOT EXISTS group_hike_insert AFTER INSERT ON documents WHEN NEW.kind='activities' BEGIN
        INSERT INTO group_hike_revisions VALUES (NEW.owner,1) ON CONFLICT(login) DO UPDATE SET revision=revision+1; END;
      CREATE TRIGGER IF NOT EXISTS group_hike_delete AFTER DELETE ON documents WHEN OLD.kind='activities' BEGIN
        INSERT INTO group_hike_revisions VALUES (OLD.owner,1) ON CONFLICT(login) DO UPDATE SET revision=revision+1; END;
      CREATE TRIGGER IF NOT EXISTS group_hike_update AFTER UPDATE ON documents BEGIN
        INSERT INTO group_hike_revisions SELECT OLD.owner,1 WHERE OLD.kind='activities' ON CONFLICT(login) DO UPDATE SET revision=revision+1;
        INSERT INTO group_hike_revisions SELECT NEW.owner,1 WHERE NEW.kind='activities' ON CONFLICT(login) DO UPDATE SET revision=revision+1; END;`);
    this.candidates=db.prepare(`SELECT body FROM documents WHERE owner=? AND kind='activities' AND json_valid(body)
      AND julianday(json_extract(body,'$.startedAt'))<=julianday(?)
      AND julianday(json_extract(body,'$.endedAt'))>=julianday(?) ORDER BY id`);
  }
  settings(login){return {groupHikes:this.db.prepare('SELECT group_hikes FROM member_settings WHERE login=?').get(login)?.group_hikes===1};}
  setSettings(login,value){
    if(!value||typeof value.groupHikes!=='boolean'||Object.keys(value).some(k=>k!=='groupHikes'))throw Error('Supply groupHikes as a boolean for your own account.');
    this.db.prepare('INSERT INTO member_settings VALUES (?,?) ON CONFLICT(login) DO UPDATE SET group_hikes=excluded.group_hikes').run(login,Number(value.groupHikes));
    this.cache.clear();return this.settings(login);
  }
  companions(owner,id,members){
    const result=this.#matches(owner,id,members);
    // Only matches are cached. Check live grants on every response so revoke/decline
    // immediately removes the id, even when neither person's track has changed.
    return {...result,companions:result.companions.map(({login,name,stats,id})=>({login,name,stats,
      ...(this.grants?.allows(login,owner,'activities',id,members||new Set())?{shared:{id}}:{})}))};
  }
  // expected: the logins the button named. If the group changed since (someone opted in or uploaded a matching hike),
  // nothing is shared and the caller is told to look again: the click never reaches someone it did not name.
  shareWithGroup(owner,id,members,expected){
    this.db.exec('BEGIN IMMEDIATE');
    try{
      // Recompute inside the write transaction; client-supplied recipients never enter here.
      this.cache.delete(JSON.stringify([owner,id]));
      const result=this.#matches(owner,id,members);
      if(result.consent===false)throw Object.assign(Error('Turn on Group hikes before sharing with the group.'),{status:403});
      const now=result.companions.map(c=>c.login).sort();
      if(!Array.isArray(expected)||expected.length!==now.length||[...expected].sort().some((l,i)=>l!==now[i]))throw Object.assign(Error('The group changed since this page loaded. Check who is listed, then share again.'),{status:409});
      const shared=[];
      for(const {login} of result.companions){
        if(!this.grants.allows(owner,login,'activities',id,members))this.grants.create({grantee:login,scope:{kind:'activities',id}},owner,members);
        shared.push(login);
      }
      this.db.exec('COMMIT');return {shared};
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  #matches(owner,id,members){
    // Check ownership before consent or cache lookup, including for shared items.
    if(!this.db.prepare("SELECT 1 FROM documents WHERE owner=? AND id=? AND kind='activities'").get(owner,id))throw Object.assign(Error('Not found.'),{status:404});
    if(!this.settings(owner).groupHikes)return {consent:false,companions:[]};
    // null means development mode only: every stored owner counts as a member.
    const consenting=this.db.prepare(`SELECT s.login,coalesce(r.revision,0) AS revision FROM member_settings s
      LEFT JOIN group_hike_revisions r ON r.login=s.login WHERE s.group_hikes=1 ORDER BY s.login`).all().filter(s=>members===null||members.has(s.login));
    if(!consenting.some(s=>s.login===owner))return {companions:[]};
    const slot=JSON.stringify([owner,id]),key=JSON.stringify(consenting),hit=this.cache.get(slot);
    if(hit?.key===key)return hit.value;
    const own=JSON.parse(this.db.prepare("SELECT body FROM documents WHERE owner=? AND id=? AND kind='activities'").get(owner,id).body),companions=[];
    for(const {login} of consenting){
      if(login===owner)continue;
      for(const row of this.candidates.all(login,own.endedAt,own.startedAt)){
        const other=JSON.parse(row.body);
        if(!together(own,other))continue;
        // The matching id stays internal until companions() verifies a live read grant.
        companions.push({...memberIdentity(login),stats:activityStats(other),id:other.id});
        break; // One row per person; duplicate imports do not duplicate companions.
      }
    }
    const value={companions};this.cache.delete(slot);this.cache.set(slot,{key,value});
    while(this.cache.size>100)this.cache.delete(this.cache.keys().next().value);
    return value;
  }
}
// A person's display name (see people.mjs: set by the server once it has them), the login alongside.
let nameOf=fallbackName;
export const setNames=fn=>{nameOf=fn;};
export const memberIdentity=login=>({login,name:nameOf(login)});
