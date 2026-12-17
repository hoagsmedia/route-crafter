// The names people are shown by (in Share with, Shared by, hiking companions), not their login emails. A name comes
// from the tailnet (seeded at deployment, or sent by Tailscale with each request) unless the person chose their own in
// Settings, which always wins. With no name known, a readable one is made from the login.
export const fallbackName=login=>{const local=String(login||'').split('@')[0].replace(/\d+$/,'');const words=local.split(/[._+-]+/).filter(Boolean);
  return words.length?words.map(w=>w[0].toUpperCase()+w.slice(1)).join(' '):String(login||'');};
const clean=name=>typeof name==='string'?name.replace(/\s+/g,' ').trim().slice(0,60):'';

// Each person's color when a route is planned together: the parts they drew, their ring on the map. Distinct on both
// the topo map and aerial imagery, and none is the default route green. A person keeps the same one (picked from their
// login) unless they choose another in Settings.
export const PALETTE=['#d9480f','#1971c2','#9c36b5','#c2255c','#2b8a3e','#e67700','#0c8599','#5f3dc4'];
const autoColor=login=>{let h=0;for(const c of String(login||''))h=(h*31+c.codePointAt(0))>>>0;return PALETTE[h%PALETTE.length];};

export class People {
  constructor(db,seed={}){this.db=db;
    db.exec('CREATE TABLE IF NOT EXISTS people (login TEXT PRIMARY KEY, name TEXT NOT NULL, chosen INTEGER NOT NULL DEFAULT 0)');
    // Separate from names: clearing a chosen name removes its row, which must not reset a chosen color.
    db.exec('CREATE TABLE IF NOT EXISTS person_colors (login TEXT PRIMARY KEY, color TEXT NOT NULL)');
    // Display units follow the person to every device (public/units.js). `at` is when they chose (the device's clock):
    // the latest choice wins, so one made offline and sent later does not undo a newer one from another device.
    db.exec('CREATE TABLE IF NOT EXISTS person_units (login TEXT PRIMARY KEY, units TEXT NOT NULL, at INTEGER NOT NULL)');
    for(const [login,name] of Object.entries(seed||{}))this.seen(login,name);}
  /** A name from the tailnet: kept unless the person chose their own. A name that is just the login is ignored. */
  seen(login,name){const l=String(login||'').toLowerCase(),n=clean(name);if(!l||!n||n.toLowerCase()===l)return;
    this.db.prepare('INSERT INTO people VALUES (?,?,0) ON CONFLICT(login) DO UPDATE SET name=excluded.name WHERE people.chosen=0 AND people.name<>excluded.name').run(l,n);}
  /** Google can supply a missing name, including for a newly linked library. */
  seed(login,name){const l=String(login||'').toLowerCase(),n=clean(name);if(!l||!n||n.toLowerCase()===l)return;
    this.db.prepare('INSERT INTO people VALUES (?,?,0) ON CONFLICT(login) DO NOTHING').run(l,n);}
  /** The person's own choice of name (empty: back to the tailnet's, or one made from the login). */
  choose(login,name){const l=String(login||'').toLowerCase(),n=clean(name);
    if(!n){this.db.prepare('DELETE FROM people WHERE login=?').run(l);return this.name(l);}
    this.db.prepare('INSERT INTO people VALUES (?,?,1) ON CONFLICT(login) DO UPDATE SET name=excluded.name, chosen=1').run(l,n);return n;}
  name(login,fallback){return this.db.prepare('SELECT name FROM people WHERE login=?').get(String(login||'').toLowerCase())?.name||fallback||fallbackName(login);}
  chosen(login){return !!this.db.prepare('SELECT chosen FROM people WHERE login=?').get(String(login||'').toLowerCase())?.chosen;}
  color(login){const l=String(login||'').toLowerCase();return this.db.prepare('SELECT color FROM person_colors WHERE login=?').get(l)?.color||autoColor(l);}
  /** A color from the palette (empty: back to the automatic one). */
  chooseColor(login,color){const l=String(login||'').toLowerCase();
    if(!color){this.db.prepare('DELETE FROM person_colors WHERE login=?').run(l);return this.color(l);}
    if(!PALETTE.includes(color))throw Error('Choose one of the route colors.');
    this.db.prepare('INSERT INTO person_colors VALUES (?,?) ON CONFLICT(login) DO UPDATE SET color=excluded.color').run(l,color);return color;}
  /** {units, at} as last chosen on any device, or null. */
  units(login){const r=this.db.prepare('SELECT units,at FROM person_units WHERE login=?').get(String(login||'').toLowerCase());return r?{units:r.units,at:r.at}:null;}
  /** Keeps the choice unless a later one is stored already; answers what is stored. */
  chooseUnits(login,units,at,now=Date.now()){const l=String(login||'').toLowerCase();
    if(!['device','imperial','metric'].includes(units))throw Error('Choose device, imperial or metric units.');
    if(!Number.isSafeInteger(at)||at<0)throw Error('Invalid units time.');
    this.db.prepare('INSERT INTO person_units VALUES (?,?,?) ON CONFLICT(login) DO UPDATE SET units=excluded.units, at=excluded.at WHERE excluded.at>person_units.at').run(l,units,Math.min(at,now));
    return this.units(l);}
}
