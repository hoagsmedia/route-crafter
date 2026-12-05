// Aerial imagery tiles from USDA NAIP (National Agriculture Imagery Program): ~0.6 m natural-colour photos of the
// lower 48 states, public domain, served by Microsoft's Planetary Computer as a newest-first mosaic. This server keeps
// every tile it fetches in SQLite, so a place you have looked at loads instantly afterwards and can go into offline
// packs. Outside NAIP coverage there is no tile (404), and the map's global imagery underneath shows instead.
import {TileStore,GB} from './tilecache.mjs';
const PC='https://planetarycomputer.microsoft.com/api/data/v1';
const IMAGERY_MIN=12,IMAGERY_MAX=18;
// The newest NAIP survey on top wherever several years overlap.
export const SEARCH={collections:['naip'],'filter-lang':'cql2-json',filter:{op:'=',args:[{property:'collection'},'naip']},sortby:[{field:'datetime',direction:'desc'}]};
export const tileURL=(id,z,x,y)=>`${PC}/mosaic/${id}/tiles/WebMercatorQuad/${z}/${x}/${y}?assets=image&asset_bidx=image%7C1%2C2%2C3&collection=naip&format=webp`;
const isWebp=b=>b.length>12&&b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP';
const NONE=Buffer.alloc(0);// cached "no NAIP here"

export class Imagery {
  constructor(db,{budget=20*GB,dir=null,maxAge,minFree,now,fetcher=fetch,concurrency=6,maxWaiting=300}={}){this.db=db;this.fetcher=fetcher;this.maxWaiting=maxWaiting;this.pending=new Map();this.slots=concurrency;this.waiting=[];this.search=null;
    // Kept here as they arrive, refreshed monthly; past the budget the least used go (see tilecache.mjs).
    this.store=new TileStore(db,'naip_tiles',{budget,dir,...(maxAge?{maxAge}:{}),...(minFree!=null?{minFree}:{}),...(now?{now}:{})});}
  // A bounded queue: past `maxWaiting` requests the server answers 503 at once instead of piling up work.
  async slot(){if(this.slots>0){this.slots--;return;}if(this.waiting.length>=this.maxWaiting)throw Object.assign(Error('Aerial imagery is busy; try again in a moment.'),{status:503});await new Promise(r=>this.waiting.push(r));}
  release(){const next=this.waiting.shift();if(next)next();else this.slots++;}
  // The mosaic search is registered once (the same query returns the same shared id) and again if it ever expires.
  searchId(fresh=false){if(fresh||!this.search){this.search=(async()=>{const r=await this.fetcher(`${PC}/mosaic/register`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(SEARCH),signal:AbortSignal.timeout(20000)});
      const v=r.ok?await r.json():null;if(!v?.searchid)throw Error(`Planetary Computer answered ${r.status}.`);return v.searchid;})();this.search.catch(()=>{this.search=null;});}
    return this.search;}
  // {body, type} for an image; null where NAIP has no imagery.
  async tile(z,x,y){
    if(![z,x,y].every(Number.isInteger)||z<IMAGERY_MIN||z>IMAGERY_MAX||x<0||y<0||x>=2**z||y>=2**z)throw Error('Invalid imagery tile.');
    const key=`${z}/${x}/${y}`,hit=this.store.get(key);
    if(hit){if(hit.stale)this.fetchTile(z,x,y,key).catch(()=>{});return hit.body.length?{body:hit.body,type:'image/webp'}:null;}
    return this.fetchTile(z,x,y,key);}
  fetchTile(z,x,y,key){if(this.pending.has(key))return this.pending.get(key);
    const save=body=>this.store.put(key,body);
    const task=(async()=>{await this.slot();try{let error;
      for(let attempt=0;attempt<2;attempt++){try{
          const r=await this.fetcher(tileURL(await this.searchId(attempt>0),z,x,y),{signal:AbortSignal.timeout(30000)});
          if(r.status===404){const why=await r.text().catch(()=>'');if(/no assets/i.test(why)){save(NONE);return null;}throw Error('mosaic not found');}
          if(!r.ok)throw Error(`Planetary Computer answered ${r.status}.`);
          const body=Buffer.from(await r.arrayBuffer());if(!isWebp(body)||body.length>2000000)throw Error('Planetary Computer returned something other than an image.');
          save(body);return {body,type:'image/webp'};}catch(e){error=e;}}
      throw Error('Aerial imagery is temporarily unavailable: '+error.message);}finally{this.release();}})();
    this.pending.set(key,task);task.finally(()=>this.pending.delete(key)).catch(()=>{});return task;
  }
}
