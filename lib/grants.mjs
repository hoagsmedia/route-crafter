import {randomBytes} from 'node:crypto';
// Person-to-person sharing between invited Tailscale accounts. A grant lets one other person READ an item
// or a whole folder from the owner's library; they can save their own copy. Owners revoke at any time.
// An 'edit' grant (single routes only) also lets that person save changes to the owner's route. Editors cannot
// delete it, move it to another folder, or share it on: those stay with the owner. A 'suggest' grant (single routes too)
// lets that person send changes the owner accepts or declines, section by section; they never change the route itself.
export class Grants {
  constructor(db){
    this.db=db;
    db.exec('CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, owner TEXT NOT NULL, grantee TEXT NOT NULL, scope TEXT NOT NULL, created TEXT NOT NULL, UNIQUE (owner,grantee,scope))');
    db.exec('CREATE INDEX IF NOT EXISTS grants_grantee ON grants (grantee)');
    if(!db.prepare('PRAGMA table_info(grants)').all().some(c=>c.name==='level'))db.exec("ALTER TABLE grants ADD COLUMN level TEXT NOT NULL DEFAULT 'view'");
  }
  scopeOf(value){
    const scope=value?.scope;
    if(scope?.folder!==undefined){if(typeof scope.folder!=='string'||!scope.folder.trim()||scope.folder.length>120)throw Error('Choose a named folder to share.');return {folder:scope.folder};}
    if(!['routes','activities','markups'].includes(scope?.kind)||!/^[a-zA-Z0-9_-]{1,100}$/.test(scope?.id||''))throw Error('Choose an item to share.');
    return {kind:scope.kind,id:scope.id};
  }
  create(value,owner,members){
    const grantee=typeof value?.grantee==='string'?value.grantee.trim().toLowerCase():'';
    if(!grantee||grantee===owner||!members.has(grantee))throw Error('Choose someone invited to this server.');
    const scope=this.scopeOf(value),level=value?.level??'view';
    if(!['view','edit','suggest'].includes(level))throw Error('Invalid sharing permission.');
    if(level!=='view'&&scope.kind!=='routes')throw Error('Only a single route can be shared for editing or suggestions.');
    // Share only what exists in the owner's own library.
    const exists=scope.folder!==undefined?this.db.prepare("SELECT 1 FROM documents WHERE owner=? AND json_valid(body) AND json_extract(body,'$.folder')=? LIMIT 1").get(owner,scope.folder):this.db.prepare('SELECT 1 FROM documents WHERE owner=? AND kind=? AND id=?').get(owner,scope.kind,scope.id);
    if(!exists)throw Error('Save it to your library before sharing.');
    const json=JSON.stringify(scope),found=this.db.prepare('SELECT id,created,level FROM grants WHERE owner=? AND grantee=? AND scope=?').get(owner,grantee,json);
    // Sharing again with a level changes it in place (view <-> edit); the grant keeps its id. Sharing again without one
    // (Share on several items at once, group hikes) keeps the level it had, so an editor is never quietly made view-only.
    // `changed`: a new share, or a new level; what the person it is shared with is told about.
    if(found&&value?.level===undefined)return {id:found.id,grantee,scope,level:found.level,created:found.created,changed:false};
    if(found){const changed=found.level!==level;if(changed)this.db.prepare('UPDATE grants SET level=? WHERE id=?').run(level,found.id);return {id:found.id,grantee,scope,level,created:found.created,changed};}
    const grant={id:randomBytes(12).toString('hex'),grantee,scope,level,created:new Date().toISOString()};
    this.db.prepare('INSERT INTO grants (id,owner,grantee,scope,created,level) VALUES (?,?,?,?,?,?)').run(grant.id,owner,grantee,json,grant.created,level);
    return {...grant,changed:true};
  }
  prune(members){const list=[...members];if(!list.length)return;const marks=list.map(()=>'?').join(',');this.db.prepare(`DELETE FROM grants WHERE owner NOT IN (${marks}) OR grantee NOT IN (${marks})`).run(...list,...list);}
  decline(id,grantee){return this.db.prepare('DELETE FROM grants WHERE id=? AND grantee=?').run(id,grantee).changes>0;}
  given(owner){return this.db.prepare('SELECT id,grantee,scope,level,created FROM grants WHERE owner=? ORDER BY created DESC').all(owner).map(g=>({...g,scope:JSON.parse(g.scope)}));}
  revoke(id,owner){return this.db.prepare('DELETE FROM grants WHERE id=? AND owner=?').run(id,owner).changes>0;}
  allows(owner,grantee,kind,id,members){
    if(!members.has(owner))return false;
    // Resolve both item and folder grants against the current document, just like received().
    return !!this.db.prepare(`SELECT 1 FROM documents d JOIN grants g ON g.owner=d.owner
      WHERE d.owner=? AND d.kind=? AND d.id=? AND g.grantee=? AND
      ((json_extract(g.scope,'$.folder') IS NOT NULL AND json_extract(g.scope,'$.folder')=json_extract(d.body,'$.folder')) OR
       (json_extract(g.scope,'$.folder') IS NULL AND json_extract(g.scope,'$.kind')=d.kind AND json_extract(g.scope,'$.id')=d.id)) LIMIT 1`).get(owner,kind,id,grantee);
  }
  // The owner's route behind an edit grant held by this person. Checked on every request: a revoke, a change to
  // view-only, the owner leaving the server or the route being deleted all end access at once.
  // `levels`: 'edit' only (by default), or also 'suggest'; the grant found says which it is.
  editGrant(id,grantee,members,levels=['edit']){
    const g=this.db.prepare("SELECT owner,level,json_extract(scope,'$.id') AS route FROM grants WHERE id=? AND grantee=? AND json_extract(scope,'$.kind')='routes'").get(String(id),grantee);
    if(!g||!levels.includes(g.level)||!members.has(g.owner)||!members.has(grantee))return null;
    return this.db.prepare("SELECT 1 FROM documents WHERE owner=? AND kind='routes' AND id=?").get(g.owner,g.route)?{owner:g.owner,id:g.route,grantId:String(id),level:g.level}:null;
  }
  /** Whether anyone currently holds an edit grant on the owner's route. */
  hasEditors(owner,id){return !!this.db.prepare("SELECT 1 FROM grants WHERE owner=? AND level='edit' AND scope=json_object('kind','routes','id',?)").get(owner,id);}
  canSuggest(owner,id,login){return !!this.db.prepare("SELECT 1 FROM grants WHERE owner=? AND grantee=? AND level='suggest' AND scope=json_object('kind','routes','id',?)").get(owner,login,id);}
  canEdit(owner,id,login){return !!this.db.prepare("SELECT 1 FROM grants WHERE owner=? AND grantee=? AND level='edit' AND scope=json_object('kind','routes','id',?)").get(owner,login,id);}
  // Everything currently shared with this person, from people who are still invited.
  received(grantee,members){
    const out=[],seen=new Set();
    // Edit grants first, so a route that is also in a view-only shared folder is listed as editable.
    for(const g of this.db.prepare("SELECT id,owner,scope,level FROM grants WHERE grantee=? ORDER BY level='edit' DESC, level='suggest' DESC, created DESC").all(grantee)){
      if(!members.has(g.owner))continue;
      const scope=JSON.parse(g.scope);
      const rows=scope.folder!==undefined?this.db.prepare("SELECT kind,body FROM documents WHERE owner=? AND json_valid(body) AND json_extract(body,'$.folder')=? ORDER BY updated DESC").all(g.owner,scope.folder):this.db.prepare('SELECT kind,body FROM documents WHERE owner=? AND kind=? AND id=?').all(g.owner,scope.kind,scope.id);
      for(const r of rows){const doc=JSON.parse(r.body),key=g.owner+'\n'+r.kind+'\n'+doc.id;if(seen.has(key))continue;seen.add(key);out.push({...doc,kind:r.kind,sharedBy:g.owner,grantId:g.id,...(g.level==='edit'?{canEdit:true}:g.level==='suggest'?{canSuggest:true}:{})});}
    }
    return out;
  }
  renameFolder(owner,name,newName){if(newName)this.db.prepare("UPDATE OR REPLACE grants SET scope=json_object('folder',?) WHERE owner=? AND scope=json_object('folder',?)").run(newName,owner,name);else this.db.prepare("DELETE FROM grants WHERE owner=? AND scope=json_object('folder',?)").run(owner,name);}
  forgetItem(owner,kind,id){this.db.prepare("DELETE FROM grants WHERE owner=? AND scope=json_object('kind',?,'id',?)").run(owner,kind,id);}
}

// Suggested changes: one per person per route, the route as they would have it (routing and waypoints) with the version
// it started from (base), and the sections the owner declined. Kept until the owner has dealt with all of it, the person
// withdraws it, loses their grant, or the route is deleted.
export class Proposals {
  constructor(db){
    this.db=db;
    db.exec('CREATE TABLE IF NOT EXISTS route_proposals (owner TEXT NOT NULL, id TEXT NOT NULL, author TEXT NOT NULL, base TEXT NOT NULL, body TEXT NOT NULL, declined TEXT NOT NULL DEFAULT \'[]\', updated TEXT NOT NULL, PRIMARY KEY (owner,id,author))');
  }
  put(owner,id,author,base,body,updated){
    // Declined sections stay declined: a section's key names both versions of its stretch, so it holds across a new base.
    this.db.prepare("INSERT INTO route_proposals (owner,id,author,base,body,declined,updated) VALUES (?,?,?,?,?,'[]',?) ON CONFLICT(owner,id,author) DO UPDATE SET base=excluded.base,body=excluded.body,updated=excluded.updated").run(owner,id,author,JSON.stringify(base),JSON.stringify(body),updated);
  }
  get(owner,id,author){const r=this.db.prepare('SELECT * FROM route_proposals WHERE owner=? AND id=? AND author=?').get(owner,id,author);return r?this.row(r):null;}
  list(owner,id){return this.db.prepare('SELECT * FROM route_proposals WHERE owner=? AND id=? ORDER BY updated').all(owner,id).map(r=>this.row(r));}
  /** Every suggestion on this owner's routes, with the route each is for. */
  all(owner){return this.db.prepare('SELECT * FROM route_proposals WHERE owner=? ORDER BY updated').all(owner).map(r=>({id:r.id,...this.row(r)}));}
  row(r){return {author:r.author,base:JSON.parse(r.base),...JSON.parse(r.body),declined:JSON.parse(r.declined),updated:r.updated};}
  decline(owner,id,author,keys){const p=this.get(owner,id,author);if(!p)return false;
    this.db.prepare('UPDATE route_proposals SET declined=? WHERE owner=? AND id=? AND author=?').run(JSON.stringify([...new Set([...p.declined,...keys])].slice(-500)),owner,id,author);return true;}
  // `updated`: only that version of it. The owner's page clears a suggestion once every part is decided, and the person
  // may have sent a newer one meanwhile, which must stay.
  remove(owner,id,author,updated){return (updated===undefined?this.db.prepare('DELETE FROM route_proposals WHERE owner=? AND id=? AND author=?').run(owner,id,author):this.db.prepare('DELETE FROM route_proposals WHERE owner=? AND id=? AND author=? AND updated=?').run(owner,id,author,updated)).changes>0;}
  forget(owner,id){this.db.prepare('DELETE FROM route_proposals WHERE owner=? AND id=?').run(owner,id);}
}
// A light history of who saved a route and when (newest first, the last 50 per route). The route itself stays the
// only copy of its geometry; this only records attribution.
export class RouteEdits {
  constructor(db){
    this.db=db;
    db.exec('CREATE TABLE IF NOT EXISTS route_edits (owner TEXT NOT NULL, id TEXT NOT NULL, editor TEXT NOT NULL, at TEXT NOT NULL, distance REAL)');
    db.exec('CREATE INDEX IF NOT EXISTS route_edits_route ON route_edits (owner,id,at)');
  }
  add(owner,id,editor,at,distance){
    this.db.prepare('INSERT INTO route_edits VALUES (?,?,?,?,?)').run(owner,id,editor,at,Number.isFinite(distance)?distance:null);
    this.db.prepare('DELETE FROM route_edits WHERE owner=? AND id=? AND rowid NOT IN (SELECT rowid FROM route_edits WHERE owner=? AND id=? ORDER BY at DESC, rowid DESC LIMIT 50)').run(owner,id,owner,id);
  }
  list(owner,id){return this.db.prepare('SELECT editor,at,distance FROM route_edits WHERE owner=? AND id=? ORDER BY at DESC, rowid DESC').all(owner,id);}
  forget(owner,id){this.db.prepare('DELETE FROM route_edits WHERE owner=? AND id=?').run(owner,id);}
}
