import {createHash,randomBytes} from 'node:crypto';
import {validateMarkup} from './geo.mjs';
// Someone with a link is not a member: they see the route, not unjoined planning lines or members' logins (who drew it).
const forLink=({lines:_l,editedBy:_e,...doc})=>doc.routing?{...doc,routing:{...doc.routing,legs:doc.routing.legs.map(({by:_,...l})=>l)}}:doc;
// A share grants read (or add-markup) access to part of ONE person's library, never across libraries.
export class Shares {
  constructor(db,legacyOwner='owner'){
    this.db=db;
    db.exec('CREATE TABLE IF NOT EXISTS shares (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, scope TEXT NOT NULL, permission TEXT NOT NULL, expires INTEGER NOT NULL, owner TEXT)');
    if(!db.prepare('PRAGMA table_info(shares)').all().some(c=>c.name==='owner'))db.exec('ALTER TABLE shares ADD COLUMN owner TEXT');
    db.prepare('UPDATE shares SET owner=? WHERE owner IS NULL').run(legacyOwner);
  }
  list(owner){return this.db.prepare('SELECT id,scope,permission,expires FROM shares WHERE owner=? ORDER BY expires DESC').all(owner).map(s=>({...s,scope:JSON.parse(s.scope)}));}
  create(value,owner){
    if(typeof owner!=='string'||!owner)throw Error('Sign in to share.');
    const scope=value?.scope,permission=value?.permission||'view';
    if(!['view','contribute'].includes(permission)||!scope)throw Error('Invalid sharing permission.');
    if(scope.folder!==undefined){if(typeof scope.folder!=='string'||!scope.folder.trim()||scope.folder.length>120)throw Error('Choose a named folder to share.');}
    else if(!['routes','activities','markups'].includes(scope.kind)||!/^[a-zA-Z0-9_-]{1,100}$/.test(scope.id||''))throw Error('Choose an item to share.');
    if(permission==='contribute'&&scope.folder===undefined)throw Error('Contribute permission is available for folders.');
    const token=randomBytes(32).toString('hex'),id=randomBytes(12).toString('hex'),expires=Date.now()+30*86400000;
    this.db.prepare('INSERT INTO shares (id,hash,scope,permission,expires,owner) VALUES (?,?,?,?,?,?)').run(id,createHash('sha256').update(token).digest('hex'),JSON.stringify(scope.folder!==undefined?{folder:scope.folder}:{kind:scope.kind,id:scope.id}),permission,expires,owner);
    return {id,token,scope,permission,expires};
  }
  prune(members){this.db.prepare('DELETE FROM shares WHERE owner NOT IN (SELECT value FROM json_each(?))').run(JSON.stringify([...members]));}
  find(token,members){if(!/^[0-9a-f]{64}$/.test(token||''))return null;const row=this.db.prepare('SELECT * FROM shares WHERE hash=? AND expires>? AND owner IS NOT NULL').get(createHash('sha256').update(token).digest('hex'),Date.now());return row&&(!members||members.has(row.owner))?{...row,scope:JSON.parse(row.scope)}:null;}
  documents(share){const rows=share.scope.folder!==undefined?this.db.prepare("SELECT kind,body FROM documents WHERE owner=? AND json_valid(body) AND json_extract(body,'$.folder')=?").all(share.owner,share.scope.folder):this.db.prepare('SELECT kind,body FROM documents WHERE owner=? AND kind=? AND id=?').all(share.owner,share.scope.kind,share.scope.id);return rows.map(r=>forLink({kind:r.kind,...JSON.parse(r.body)}));}
  contribute(share,value){if(share.permission!=='contribute'||share.scope.folder===undefined)throw Error('This link is view-only.');const doc={...validateMarkup({...value,folder:share.scope.folder}),id:randomBytes(12).toString('hex'),updatedAt:new Date().toISOString()};this.db.prepare('INSERT INTO documents (owner,id,kind,body,updated) VALUES (?,?,?,?,?)').run(share.owner,doc.id,'markups',JSON.stringify(doc),doc.updatedAt);return doc;}
  // Deleting an item ends its links: an item later saved again under the same id must not reopen to an old link.
  forgetItem(owner,kind,id){this.db.prepare("DELETE FROM shares WHERE owner=? AND json_extract(scope,'$.kind')=? AND json_extract(scope,'$.id')=?").run(owner,kind,id);}
  revoke(id,owner){this.db.prepare('DELETE FROM shares WHERE id=? AND owner=?').run(id,owner);}
}
