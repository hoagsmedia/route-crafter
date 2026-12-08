// Live permit availability, read from Recreation.gov's own website feed. That feed is UNDOCUMENTED (RIDB, the official
// API, has no availability): a deliberate exception to "documented providers only", approved by the project owner 2026-12-02.
// Read-only, never books. Only permits on the Inyo system (Inyo wilderness, Mt. Whitney) are read; one request per
// permit and month, at most every 15 minutes (shared by everyone on this server), identified, and backed off after an
// error. An unchanged last answer carries its original check time; an unreadable feed supplies no counts.
import {validEntryDate} from './permit-calendar.mjs';

const BASE='https://www.recreation.gov/api',UA='RouteCrafter/1 (personal hiking planner; read-only availability)';
const FRESH=15*60000,ENTRANCES=24*3600000,BACKOFF=30*60000;
// A cached answer may be displayed with its timestamp through an outage. Alert only on a current observation.
export const freshMonth=(month,now)=>{const age=now-Date.parse(month?.checkedAt);return age>=0&&age<FRESH;};
export const supportedPermit=s=>s==='233262'||s==='445860';
export const entranceOK=s=>typeof s==='string'&&/^[A-Z]{2}\d{1,6}(?:\.\d{1,4})?$/.test(s);
const record=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const monthOK=s=>typeof s==='string'&&/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(s);

// An entrance's own page text (Recreation.gov's permit content: description and "Need to know"), reduced to plain
// paragraphs, list items and links to the managing agencies' pages (https only). No HTML reaches the browser.
const LINK_HOSTS=/(^|\.)(fs\.usda\.gov|nps\.gov|recreation\.gov|blm\.gov|fws\.gov|ca\.gov)$/i;
const entity=t=>t.replace(/&nbsp;| /g,' ').replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&#39;|&rsquo;/g,'’').replace(/&lt;/g,'<').replace(/&gt;/g,'>');
const text=h=>entity(String(h).replace(/<[^>]*>/g,'')).replace(/\s+/g,' ').trim().slice(0,1200);
function linksIn(h){const out=[];for(const m of String(h).matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)){
  let u;try{u=new URL(entity(m[1]));}catch{continue;}if(u.protocol!=='https:'||!LINK_HOSTS.test(u.hostname))continue;
  out.push({url:u.href,title:text(m[2]).slice(0,120)||u.hostname});}return out;}
export function entranceGuide(division){
  const html=String(division?.description||''),notes=String(division?.description_map?.need_to_know||'');
  const blocks=h=>[...h.matchAll(/<(p|li)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map(m=>({tag:m[1].toLowerCase(),html:m[2],text:text(m[2])})).filter(b=>b.text);
  const about=[],links=[],intro=[],items=[];
  // A paragraph that is only links keeps just the allowed links; one with its own words is text (plus its links).
  for(const b of blocks(html)){const l=linksIn(b.html),own=text(b.html.replace(/<a\b[\s\S]*?<\/a>/gi,''));if(/<a\b/i.test(b.html)&&own.length<3)links.push(...l);else{about.push(b.text);links.push(...l);}}
  for(const b of blocks(notes)){if(b.tag==='li'){items.push(b.text);continue;}
    if(/<p\b/i.test(b.html))continue;// a list item's own inner paragraph
    const l=linksIn(b.html);if(l.length){links.push(...l.map(x=>({...x,title:/webpage/i.test(b.text)?'USFS page: '+x.title.replace(/\.$/,''):x.title})));}else intro.push(b.text);}
  const map=links.find(l=>/\.pdf($|\?)/i.test(l.url)&&/map/i.test(l.title+l.url));
  return {about:about.slice(0,6),notes:{intro:intro.slice(0,3),items:items.slice(0,20)},links:links.filter(l=>l!==map).slice(0,6),...(map?{map:map.url}:{})};
}
export class PermitAvailability{
  constructor({enabled=true,fetcher=globalThis.fetch,now=()=>Date.now()}={}){this.enabled=enabled;this.fetch=fetcher;this.now=now;this.months=new Map();this.entrances=new Map();this.loadingNames=new Map();this.down=new Map();this.inflight=new Map();}
  async get(path){
    const r=await this.fetch(BASE+path,{headers:{'User-Agent':UA,Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(20000)});
    if(!r.ok)throw Error('Recreation.gov availability unavailable');
    return (await r.json().catch(()=>null))?.payload;
  }
  // Entrance number → {code, name} (e.g. 520 → JM39 Cottonwood Lakes), kept a day.
  async entranceNames(permit){
    const hit=this.entrances.get(permit);if(hit&&this.now()-hit.at<ENTRANCES)return hit.map;
    if(this.loadingNames.has(permit))return this.loadingNames.get(permit);
    const job=this.get('/permitcontent/'+permit).then(p=>{
      const map=new Map(),codes=new Set(),ambiguous=new Set();
      for(const [id,d] of Object.entries(record(p?.divisions)?p.divisions:{})){
        if(!/^\d{1,12}$/.test(id)||!entranceOK(d?.code))continue;
        if(codes.has(d.code))ambiguous.add(d.code);codes.add(d.code);
        map.set(id,{code:d.code,name:typeof d.name==='string'?d.name.slice(0,120):'',guide:entranceGuide(d)});
      }
      for(const [id,d] of map)if(ambiguous.has(d.code))map.delete(id);
      if(map.size)this.entrances.set(permit,{at:this.now(),map});return map;
    }).finally(()=>this.loadingNames.delete(permit));
    this.loadingNames.set(permit,job);return job;
  }
  /** An entrance's page text by its code (see entranceGuide), or null. Uses the daily entrance list. */
  async guide(permit,code){
    if(!this.enabled||!supportedPermit(permit)||!entranceOK(code))return null;
    let names;try{names=await this.entranceNames(permit);}catch{return null;}
    for(const d of names.values())if(d.code===code)return {code,name:d.name,...d.guide};
    return null;
  }
  /** {checkedAt, entrances:{CODE:{name, days:{'YYYY-MM-DD':{remaining,total}}}}} for one permit and month, or null. */
  async month(permit,month){
    if(!this.enabled)return null;
    if(!supportedPermit(permit)||!monthOK(month))return null;
    const key=permit+'/'+month,hit=this.months.get(key);
    if(hit&&this.now()-hit.at<FRESH)return hit.value;
    if(this.inflight.has(key))return this.inflight.get(key);
    if((this.down.get(permit)||0)>this.now())return hit?.value??null;// backing off: the last answer, or none
    // Reserve room before starting a new month. Keep fresh entries for the full polling interval.
    if(this.inflight.size>=8)return hit?.value??null;
    if(!hit&&this.months.size+this.inflight.size>=96){
      const old=[...this.months].find(([k,h])=>this.now()-h.at>=FRESH&&!this.inflight.has(k));
      if(!old)return null;this.months.delete(old[0]);
    }
    const job=(async()=>{
      try{
        const [y,m]=month.split('-').map(Number),last=new Date(Date.UTC(y,m,0)).getUTCDate();
        const [names,payload]=await Promise.all([this.entranceNames(permit),this.get(`/permitinyo/${permit}/availabilityv2?start_date=${month}-01&end_date=${month}-${String(last).padStart(2,'0')}&commercial_acct=false`)]);
        if(!names.size||!record(payload)){
          this.down.set(permit,this.now()+BACKOFF);this.months.set(key,{at:this.now(),value:null});return null;
        }
        // released: the last day the feed lists (dates open six months ahead); quota: whether any listed day has one.
        const entrances={};let released=null,quota=false;
        for(const [date,byId] of Object.entries(payload)){
          if(!date.startsWith(month+'-')||!validEntryDate(date)||!record(byId))continue;
          if(!released||date>released)released=date;
          for(const [id,v] of Object.entries(byId)){
            const name=names.get(id),q=v?.quota_usage_by_member_daily;if(!name||!q||!Number.isSafeInteger(q.remaining)||!Number.isSafeInteger(q.total))continue;
            // Not yet released (Recreation.gov's NR): no count to show yet, only when the day opens (an ISO time).
            if(v.not_yet_released===true){const at=typeof v.release_date==='string'&&Number.isFinite(Date.parse(v.release_date))?new Date(v.release_date).toISOString():null;
              quota=true;(entrances[name.code]??={name:name.name,days:{}}).days[date]={nr:true,...(at?{release:at}:{})};continue;}
            if(q.total>=900000||q.total<=0||q.remaining<0||q.remaining>q.total)continue;// no quota that day (out of season): nothing to count
            quota=true;(entrances[name.code]??={name:name.name,days:{}}).days[date]={remaining:q.remaining,total:q.total};
          }
        }
        const value={checkedAt:new Date(this.now()).toISOString(),entrances,released,quota};this.months.set(key,{at:this.now(),value});return value;
      }catch{this.down.set(permit,this.now()+BACKOFF);return hit?.value??null;}
      finally{this.inflight.delete(key);}
    })();
    this.inflight.set(key,job);return job;
  }
}
