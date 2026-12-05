// Label fonts (glyph ranges) and icon sprites for the vector basemap, from Protomaps' basemaps-assets (BSD/OFL).
// Fetched once by the server and kept in SQLite, so browsers never contact a third party for them.
const ORIGIN='https://protomaps.github.io/basemaps-assets/';
const FONT=/^fonts\/([A-Za-z0-9 ]{1,60}(?:,[A-Za-z0-9 ]{1,60}){0,3})\/(\d{1,5})-(\d{1,5})\.pbf$/,SPRITE=/^sprites\/v4\/(light|dark|white|grayscale|black)(@2x)?\.(json|png)$/;
const types={pbf:'application/x-protobuf',json:'application/json',png:'image/png'};

// The decoded asset path, or null if it is not a font range or sprite file.
export function assetPath(raw){let path;try{path=decodeURIComponent(raw);}catch{return null;}
  const font=path.match(FONT);if(font){const start=+font[2],end=+font[3];return end-start===255&&start%256===0&&end<=65535?path:null;}
  return SPRITE.test(path)?path:null;}

export class BasemapAssets {
  constructor(db,{fetcher=fetch}={}){this.db=db;this.fetcher=fetcher;this.pending=new Map();
    db.exec('CREATE TABLE IF NOT EXISTS basemap_assets (path TEXT PRIMARY KEY, body BLOB NOT NULL, fetched INTEGER NOT NULL)');}
  async get(path){const type=types[path.split('.').pop()];
    const row=this.db.prepare('SELECT body FROM basemap_assets WHERE path=?').get(path);if(row)return {body:Buffer.from(row.body),type};
    if(this.pending.has(path))return this.pending.get(path);
    const task=(async()=>{const url=ORIGIN+path.split('/').map(encodeURIComponent).join('/');
      const r=await this.fetcher(url,{signal:AbortSignal.timeout(20000)});if(!r.ok)throw Object.assign(Error(`Map asset unavailable (${r.status}).`),{status:r.status===404?404:502});
      const body=Buffer.from(await r.arrayBuffer());if(body.length>3000000)throw Error('Map asset too large.');
      this.db.prepare('INSERT OR REPLACE INTO basemap_assets VALUES (?,?,?)').run(path,body,Date.now());return {body,type};})();
    this.pending.set(path,task);task.finally(()=>this.pending.delete(path)).catch(()=>{});return task;}
}
