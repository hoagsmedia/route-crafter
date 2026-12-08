// Permit watches: a saved route's entry date that is full at its permit entrance is watched, and the route's owner gets a
// push on their phones when a spot opens there (a cancellation or a release). Checked every 15 minutes through the shared
// availability cache (lib/permit-availability.mjs); one push per opening, again only after it has filled up once more.
import {validEntryDate} from './permit-calendar.mjs';
import {supportedPermit,entranceOK,freshMonth} from './permit-availability.mjs';
import {permitBookingUrl} from './recgov-links.mjs';
import {tokenOK} from './push.mjs';

const idOK=s=>typeof s==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(s);
const pacific=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'});

export function preparePermitWatch(db){
  db.exec(`CREATE TABLE IF NOT EXISTS push_tokens(token TEXT PRIMARY KEY,owner TEXT NOT NULL,env TEXT NOT NULL,updated TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS permit_watches(owner TEXT NOT NULL,route TEXT NOT NULL,permit TEXT NOT NULL,entrance TEXT NOT NULL,date TEXT NOT NULL,
      name TEXT NOT NULL,remaining INTEGER,PRIMARY KEY(owner,route,permit,entrance));
    CREATE TRIGGER IF NOT EXISTS delete_permit_watches AFTER DELETE ON documents WHEN old.kind='routes' BEGIN
      DELETE FROM permit_watches WHERE owner=old.owner AND route=old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS changed_permit_watch AFTER UPDATE OF body ON documents WHEN old.kind='routes'
      AND EXISTS(SELECT 1 FROM permit_watches WHERE owner=old.owner AND route=old.id)
      AND (json_extract(new.body,'$.entryDate','$.permitEntry','$.trip','$.outAndBack','$.points')
        IS NOT json_extract(old.body,'$.entryDate','$.permitEntry','$.trip','$.outAndBack','$.points')) BEGIN
      DELETE FROM permit_watches WHERE owner=old.owner AND route=old.id;
    END;
    CREATE TABLE IF NOT EXISTS permit_deliveries(owner TEXT,route TEXT,permit TEXT,entrance TEXT,token TEXT,
      PRIMARY KEY(owner,route,permit,entrance,token));
    CREATE TRIGGER IF NOT EXISTS forget_permit_deliveries AFTER DELETE ON permit_watches BEGIN
      DELETE FROM permit_deliveries WHERE owner=old.owner AND route=old.route AND permit=old.permit AND entrance=old.entrance;
    END;
    DELETE FROM permit_watches WHERE NOT EXISTS(SELECT 1 FROM documents d WHERE d.owner=permit_watches.owner
      AND d.kind='routes' AND d.id=permit_watches.route AND json_extract(d.body,'$.entryDate')=permit_watches.date)`);
}

export class PermitWatcher{
  constructor({db,availability,apns,now=()=>Date.now(),log=console,isMember=()=>true}){Object.assign(this,{db,availability,apns,now,log,isMember});}
  /** A phone's push address for this person (env: 'production' for TestFlight and App Store builds, 'sandbox' from Xcode). */
  setToken(owner,token,env){
    if(!tokenOK(token)||!['production','sandbox'].includes(env))throw Error('Invalid push token.');
    this.db.prepare('INSERT INTO push_tokens(token,owner,env,updated) VALUES(?,?,?,?) ON CONFLICT(token) DO UPDATE SET owner=excluded.owner,env=excluded.env,updated=excluded.updated')
      .run(token.toLowerCase(),owner,env,new Date(this.now()).toISOString());
  }
  /** Watch one permit entrance on a route's entry date (replacing that route's earlier date for it). */
  async watch(owner,{route,permit,entrance,date,updatedAt}){
    if(!idOK(route)||!supportedPermit(permit)||!entranceOK(entrance)||!validEntryDate(date))throw Error('Invalid permit watch.');
    const saved=()=>this.db.prepare("SELECT updated,json_extract(body,'$.entryDate') AS date FROM documents WHERE owner=? AND id=? AND kind='routes'").get(owner,route);
    const row=saved();if(!row)return false;
    if(row.date!==date||(updatedAt!=null&&row.updated!==updatedAt)||date<pacific.format(this.now()))return true;
    const month=await this.availability.month(permit,date.slice(0,7)),entry=month?.entrances?.[entrance];
    if(entry?.days?.[date]?.remaining===0&&saved()?.updated===row.updated){
      this.db.prepare('DELETE FROM permit_deliveries WHERE owner=? AND route=? AND permit=? AND entrance=?').run(owner,route,permit,entrance);
      this.db.prepare(`INSERT INTO permit_watches(owner,route,permit,entrance,date,name,remaining) VALUES(?,?,?,?,?,?,0)
        ON CONFLICT(owner,route,permit,entrance) DO UPDATE SET remaining=0`).run(owner,route,permit,entrance,date,entry.name);
    }
    return true;
  }
  /** Whether an opening on this date would reach a phone: it is watched, pushes are set up and a phone is registered. */
  watching(owner,{route,permit,entrance,date}={}){
    return !!this.apns&&idOK(route)&&supportedPermit(permit)&&entranceOK(entrance)&&validEntryDate(date)&&!!this.db.prepare(`SELECT 1 FROM permit_watches w WHERE owner=? AND route=? AND permit=? AND entrance=? AND date=?
      AND EXISTS(SELECT 1 FROM push_tokens t WHERE t.owner=w.owner)`).get(owner,route,permit,entrance,date);
  }
  unwatch(owner,route){if(idOK(route))this.db.prepare('DELETE FROM permit_watches WHERE owner=? AND route=?').run(owner,route);}
  tick(){
    return this.running??=this.check().finally(()=>{this.running=null;});
  }
  async check(){
    this.db.prepare('DELETE FROM permit_watches WHERE date<?').run(pacific.format(this.now()));
    const watches=this.db.prepare('SELECT * FROM permit_watches ORDER BY permit,substr(date,1,7)').all(),sent=[];
    const where=' WHERE owner=? AND route=? AND permit=? AND entrance=?';
    let key,month;
    for(const w of watches){
      if(!this.isMember(w.owner)||!idOK(w.route)||!supportedPermit(w.permit)||!entranceOK(w.entrance)||!validEntryDate(w.date))continue;
      const next=w.permit+'/'+w.date.slice(0,7);
      if(key!==next){month=await this.availability.month(w.permit,w.date.slice(0,7));key=next;}
      const entry=month?.entrances?.[w.entrance],v=entry?.days?.[w.date];if(!v||v.nr||!Number.isSafeInteger(v.remaining)||!freshMonth(month,this.now()))continue;// not yet released: nothing opened
      const args=[w.owner,w.route,w.permit,w.entrance],current=()=>w.date>=pacific.format(this.now())&&this.db.prepare('SELECT 1 FROM permit_watches'+where+' AND date=?').get(...args,w.date);
      if(!current())continue;
      if(v.remaining===0)this.db.prepare('DELETE FROM permit_deliveries'+where).run(...args);
      else if(!w.remaining){
        if(!this.apns)continue;
        // Keep successes across retries so one unavailable phone cannot duplicate another phone's alert.
        const day=new Date(w.date).toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric',timeZone:'UTC'});
        const message={title:'Permit open: '+w.entrance+(entry.name?' '+entry.name:''),
          body:`${v.remaining} of ${v.total} left for ${day}. Book on Recreation.gov.`,data:{permitBooking:permitBookingUrl(w.permit),entryDate:w.date,route:w.route}};
        let retry=false;
        for(const t of this.db.prepare('SELECT token,env,updated FROM push_tokens WHERE owner=? AND token NOT IN (SELECT token FROM permit_deliveries'+where+')').all(w.owner,...args)){
          if(!current())break;
          const device=' WHERE owner=? AND token=? AND env=? AND updated=?',registration=[w.owner,t.token,t.env,t.updated];
          if(!this.db.prepare('SELECT 1 FROM push_tokens'+device).get(...registration))continue;
          const r=await this.apns.send(t.token,t.env,message);
          if(r.status===410||r.reason==='BadDeviceToken'||r.reason==='Unregistered'){
            if(r.timestamp==null||r.timestamp>=Date.parse(t.updated))this.db.prepare('DELETE FROM push_tokens'+device).run(...registration);
            else retry=true;// Apple invalidated an earlier registration.
          }
          else if(r.status!==200){retry=true;this.log.warn?.(`Permit push not delivered (${r.status} ${r.reason})`);}
          else if(current()){this.db.prepare('INSERT OR IGNORE INTO permit_deliveries VALUES(?,?,?,?,?)').run(...args,t.token);sent.push({owner:w.owner,token:t.token,...message});}
        }
        if(retry||!current()||!this.db.prepare('SELECT 1 FROM permit_deliveries'+where).get(...args))continue;
      }
      this.db.prepare('UPDATE permit_watches SET remaining=?'+where+' AND date=?').run(v.remaining,...args,w.date);
    }
    return sent;
  }
  start(every=15*60000){const run=()=>this.tick().catch(e=>this.log.warn?.('Permit watch check failed: '+e.message));const t=setInterval(run,every);t.unref?.();setTimeout(run,60000).unref?.();return t;}
}
