// Phones running the Route Crafter app, per person, and the routes sent to them from a computer to save offline.
// A device is known only after the app has opened there while signed in; a send waits until that device next opens.
const ID=/^[a-zA-Z0-9_-]{8,64}$/,ROUTE=/^[a-zA-Z0-9_-]{1,100}$/,LAYERS=['topo','imagery','terrain'];
import {randomBytes} from 'node:crypto';
export class Devices {
  constructor(db){this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS devices (owner TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, seen TEXT NOT NULL, PRIMARY KEY (owner,id));
      CREATE TABLE IF NOT EXISTS device_sends (owner TEXT NOT NULL, device TEXT NOT NULL, route TEXT NOT NULL, sent TEXT NOT NULL, done TEXT, PRIMARY KEY (owner,device,route))`);
    // A map area sent on its own (no route) keeps what to download here; `route` is then its own id, "area-…".
    if(!db.prepare('PRAGMA table_info(device_sends)').all().some(c=>c.name==='area'))db.exec('ALTER TABLE device_sends ADD COLUMN area TEXT');
    // A name you gave a device (Settings) is kept when the app opens there again.
    if(!db.prepare('PRAGMA table_info(devices)').all().some(c=>c.name==='custom'))db.exec('ALTER TABLE devices ADD COLUMN custom INTEGER NOT NULL DEFAULT 0');}
  /** The app opened on this device: remember it, and answer with the routes waiting to be saved there. */
  hello(owner,value){const id=String(value?.id||''),name=String(value?.name||'').trim().slice(0,60)||'iPhone';if(!ID.test(id))throw Error('Invalid device.');
    // The app now names itself with a stable id: the entry it used before on this phone (`replaces`) becomes this one,
    // with its name and anything still waiting to be saved there.
    const old=String(value?.replaces||''),before=ID.test(old)&&old!==id?this.db.prepare('SELECT name,custom FROM devices WHERE owner=? AND id=?').get(owner,old):null;
    this.db.prepare('INSERT INTO devices (owner,id,name,seen,custom) VALUES (?,?,?,?,0) ON CONFLICT(owner,id) DO UPDATE SET name=CASE WHEN custom THEN name ELSE excluded.name END, seen=excluded.seen').run(owner,id,name,new Date().toISOString());
    if(before){this.db.prepare('UPDATE OR IGNORE device_sends SET device=? WHERE owner=? AND device=?').run(id,owner,old);this.forget(owner,old);
      if(before.custom)this.db.prepare('UPDATE devices SET name=?,custom=1 WHERE owner=? AND id=? AND custom=0').run(before.name,owner,id);}
    return {pending:this.db.prepare('SELECT route,area,sent FROM device_sends WHERE owner=? AND device=? AND done IS NULL ORDER BY sent').all(owner,id).map(r=>({route:r.route,sent:r.sent,area:r.area?JSON.parse(r.area):null}))};}
  /** This person's devices, most recently opened first, with what was sent to each. */
  list(owner){const sends=this.db.prepare('SELECT device,route,sent,done FROM device_sends WHERE owner=?').all(owner);
    return this.db.prepare('SELECT id,name,seen FROM devices WHERE owner=? ORDER BY seen DESC').all(owner).map(d=>({...d,sends:sends.filter(s=>s.device===d.id).map(({device:_d,...s})=>s)}));}
  send(owner,device,route){if(!ROUTE.test(String(route||'')))throw Error('Choose a route.');
    if(!this.db.prepare('SELECT 1 FROM devices WHERE owner=? AND id=?').get(owner,device))throw Error('That device is not signed in to your server.');
    if(!this.db.prepare("SELECT 1 FROM documents WHERE owner=? AND kind='routes' AND id=?").get(owner,route))throw Error('Save the route before sending it.');
    // Sending again (say after the map was deleted on the phone) queues it again.
    const previous=this.db.prepare('SELECT sent FROM device_sends WHERE owner=? AND device=? AND route=?').get(owner,device,route);
    const sent=new Date(Math.max(Date.now(),previous?Date.parse(previous.sent)+1:0)).toISOString();
    this.db.prepare('INSERT INTO device_sends (owner,device,route,sent) VALUES (?,?,?,?) ON CONFLICT(owner,device,route) DO UPDATE SET sent=excluded.sent, done=NULL').run(owner,device,route,sent);
    return {ok:true};}
  /** A map area to save offline on the device: a name, its bounds and the map layers. Up to about 1° across. */
  sendArea(owner,device,value){const b=value?.bounds,name=String(value?.name||'').trim().slice(0,120)||'Map area',layers=Array.isArray(value?.layers)?[...new Set(value.layers)]:[];
    if(!b||![b.s,b.n,b.w,b.e].every(Number.isFinite)||b.s>=b.n||b.w>=b.e||b.s<-85||b.n>85||b.w<-180||b.e>180||b.n-b.s>1||b.e-b.w>1)throw Error('Choose a smaller map area.');
    if(!layers.length||layers.some(l=>!LAYERS.includes(l)))throw Error('Choose at least one map layer.');
    if(!this.db.prepare('SELECT 1 FROM devices WHERE owner=? AND id=?').get(owner,device))throw Error('That device is not signed in to your server.');
    const id='area-'+randomBytes(8).toString('hex'),area={name,bounds:{s:b.s,n:b.n,w:b.w,e:b.e},layers};
    this.db.prepare('INSERT INTO device_sends (owner,device,route,sent,area) VALUES (?,?,?,?,?)').run(owner,device,id,new Date().toISOString(),JSON.stringify(area));return {ok:true,id};}
  done(owner,device,route,sent){this.db.prepare('UPDATE device_sends SET done=? WHERE owner=? AND device=? AND route=? AND sent=? AND done IS NULL').run(new Date().toISOString(),owner,String(device),String(route),String(sent));return {ok:true};}
  /** Your own name for a device ("Trail phone"); empty goes back to the name the app gives. */
  rename(owner,device,value){const name=String(value??'').trim().slice(0,60);
    if(!this.db.prepare('SELECT 1 FROM devices WHERE owner=? AND id=?').get(owner,device))throw Error('That device is not signed in to your server.');
    this.db.prepare('UPDATE devices SET name=?,custom=? WHERE owner=? AND id=?').run(name||'iPhone',name?1:0,owner,device);return {ok:true};}
  forget(owner,device){this.db.prepare('DELETE FROM device_sends WHERE owner=? AND device=?').run(owner,device);this.db.prepare('DELETE FROM devices WHERE owner=? AND id=?').run(owner,device);return {ok:true};}
}
