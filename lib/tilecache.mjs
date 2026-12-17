// Map tiles kept on the server: every tile fetched from a provider is stored the moment it arrives and served from
// here afterwards. A tile older than `maxAge` (a month) is still served at once, and fetched again in the background.
// The store has a size budget: past it (or when the disk runs short of `minFree`) the tiles used least recently go.
import {statfsSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';

export const MONTH=30*24*3600*1000,GB=2**30;
const counters=()=>({written:0,writtenBytes:0,dropped:0,droppedBytes:0,flushes:0,maxCommitMs:0});

// Existing SQLite files need a one-time rebuild to gain the pointer map for incremental vacuum.
export function prepareMapCache(db,dir){
  db.exec('PRAGMA auto_vacuum=INCREMENTAL');
  if(db.prepare('PRAGMA auto_vacuum').get().auto_vacuum===0){
    const bytes=db.prepare('PRAGMA page_count').get().page_count*db.prepare('PRAGMA page_size').get().page_size;
    try{const disk=statfsSync(dir);
      if(disk.bavail*disk.bsize>=30*GB+2*bytes)db.exec('VACUUM');
      else console.warn('Map cache compaction deferred until more disk space is available.');
    }catch{console.warn('Map cache compaction deferred until the next startup.');}
  }
  // NORMAL is safe here because this database contains only refillable map caches.
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA journal_size_limit=67108864; PRAGMA busy_timeout=2000');
  try{db.exec('PRAGMA wal_checkpoint(TRUNCATE)');}catch{/* A busy cache can checkpoint later. */}
}

export class TileStore {
  /** `table` holds (key, body, fetched[, size, used]); older tables gain the size and last-used columns here. */
  constructor(db,table,{budget=10*GB,maxAge=MONTH,minFree=30*GB,dir=null,now=Date.now}={}){
    if(!/^[a-z_]+$/.test(table))throw Error('Bad table name.');
    Object.assign(this,{db,table,budget,maxAge,minFree,dir,now});this.touched=new Set();
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (key TEXT PRIMARY KEY, body BLOB NOT NULL, fetched INTEGER NOT NULL)`);
    const cols=db.prepare(`PRAGMA table_info(${table})`).all().map(c=>c.name);
    if(!cols.includes('size'))db.exec(`ALTER TABLE ${table} ADD COLUMN size INTEGER`);
    if(!cols.includes('used'))db.exec(`ALTER TABLE ${table} ADD COLUMN used INTEGER`);
    // Tiles stored before sizes were kept: measured once.
    db.exec(`UPDATE ${table} SET size=CASE WHEN length(body)=0 THEN 128 ELSE length(body) END WHERE size IS NULL OR size=0`);db.exec(`UPDATE ${table} SET used=fetched WHERE used IS NULL`);
    db.exec(`CREATE INDEX IF NOT EXISTS ${table}_used ON ${table}(used)`);
    this.bytes=db.prepare(`SELECT COALESCE(SUM(size),0) n FROM ${table}`).get().n;
    this.q={get:db.prepare(`SELECT body,fetched FROM ${table} WHERE key=?`),size:db.prepare(`SELECT size FROM ${table} WHERE key=?`),
      put:db.prepare(`INSERT OR REPLACE INTO ${table} (key,body,fetched,size,used) VALUES (?,?,?,?,?)`),use:db.prepare(`UPDATE ${table} SET used=? WHERE key=?`),
      oldest:db.prepare(`SELECT key,size FROM ${table} ORDER BY used LIMIT ?`),drop:db.prepare(`DELETE FROM ${table} WHERE key=?`)};
    this.stats=counters();
    if(!process.env.NODE_TEST_CONTEXT)setInterval(()=>this.report(),60000).unref();}
  report(log=console.log){const s=this.stats;this.stats=counters();
    if(s.writtenBytes>8*2**20||s.droppedBytes>8*2**20||s.maxCommitMs>100)
      log(`${this.table} wrote ${s.written} (${s.writtenBytes} bytes), dropped ${s.dropped} (${s.droppedBytes} bytes), ${s.flushes} flushes, longest commit ${s.maxCommitMs.toFixed(1)} ms`);}
  commitTime(start){this.stats.maxCommitMs=Math.max(this.stats.maxCommitMs,performance.now()-start);}
  /** {body, stale} for a stored tile (stale: older than maxAge, so worth fetching again), or null. */
  get(key){const row=this.q.get.get(key);if(!row)return null;
    // Last-used times are written in batches, not on every read of a busy map.
    this.touched.add(key);if(this.touched.size>=200)this.flush();else if(!this.timer){this.timer=setTimeout(()=>this.flush(),30000);this.timer.unref?.();}
    return {body:Buffer.from(row.body),stale:this.now()-row.fetched>this.maxAge};}
  // One commit per batch. Hundreds of individual disk commits block unrelated HTTP requests.
  batch(fn){const start=performance.now();this.db.exec('SAVEPOINT tile_batch');try{const result=fn();this.db.exec('RELEASE tile_batch');this.commitTime(start);return result;}
    catch(e){this.db.exec('ROLLBACK TO tile_batch; RELEASE tile_batch');throw e;}}
  flush(){clearTimeout(this.timer);this.timer=null;if(!this.touched.size)return;const t=this.now();
    this.batch(()=>{for(const key of this.touched)this.q.use.run(t,key);});this.touched.clear();this.stats.flushes++;}
  put(key,body){const t=this.now(),old=this.q.size.get(key)?.size||0,size=body.length||128,start=performance.now();
    this.q.put.run(key,body,t,size,t);this.commitTime(start);this.bytes+=size-old;
    this.stats.written++;this.stats.writtenBytes+=size;this.trim();}
  /** Free space on the disk holding the store (Infinity when unknown). */
  free(){if(!this.dir)return Infinity;try{const s=statfsSync(this.dir);return s.bavail*s.bsize;}catch{return Infinity;}}
  // Least recently used first, down to 95% of the budget. When the disk is short, the budget shrinks to what fits above
  // its floor: SQLite reuses the space of deleted tiles for new ones, so the file stops growing.
  trim(){if(this.drainTimer)return;
    const free=this.free(),limit=Math.min(this.budget,free<Infinity?this.bytes+free-this.minFree:Infinity);if(this.bytes<=limit)return;
    this.trimBatch(Math.max(0,limit*.95));}
  // Keep one target across ticks, even as puts arrive. Publish the new count only after a successful commit.
  trimBatch(target){this.drainTimer=null;if(this.bytes<=target)return;
    this.flush(); // Include reads since the previous batch before choosing eviction candidates.
    const rows=this.q.oldest.all(200);if(!rows.length){this.bytes=0;return;}
    let count=0,bytes=0;
    this.batch(()=>{for(const r of rows){this.q.drop.run(r.key);count++;bytes+=r.size;if(this.bytes-bytes<=target)break;}});
    this.bytes-=bytes;this.stats.dropped+=count;this.stats.droppedBytes+=bytes;
    if(this.bytes>target)this.drainTimer=setTimeout(()=>{
      try{this.trimBatch(target);}catch{console.warn(`${this.table} trim deferred`);}
    },1).unref();}
  async waitForDrain(){while(this.drainTimer)await delay(1);}
}
