import {createHash,randomBytes} from 'node:crypto';

// Who may sign in on the public server: Google and Apple accounts, each optionally linked to a Tailscale login (it then
// opens that person's library). google-members.txt (through GOOGLE_ALLOWED_EMAILS/GOOGLE_LINKS) still invites Google
// accounts; the owner adds, links and removes members at runtime, approves people from the waiting list, and creates
// single-use invite links. Each account keeps its session epoch (bumped on removal or relinking) and Google subject pin.
const failure=(status,message)=>Object.assign(Error(message),{status});
const opaque=()=>randomBytes(12).toString('base64url');
const hash=token=>createHash('sha256').update(token).digest('hex');
const inviteDays=7,waitingCap=200,declineDays=7;
export const isInviteToken=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{43}$/.test(value);
// Typed names and notes reach the owner's lock screen: no control, format or bidi characters (no spoofed names).
export const clean=(value,max)=>typeof value==='string'?value.normalize('NFC').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu,'').replace(/\s+/g,' ').trim().slice(0,max):'';
const emailPattern=/^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const validEmail=email=>typeof email==='string'&&email.length<=254&&emailPattern.test(email);

// A session names its account: a Google email (unchanged, so existing sessions keep working) or apple:<sub>.
export const subjectOf=(provider,key)=>provider==='apple'?'apple:'+key:key;
const parse=subject=>typeof subject!=='string'?[]:subject.startsWith('apple:')?['apple',subject.slice(6)]:['google',subject];

export class Members {
  constructor(db,{file=new Map(),tailscale=null,owner=null}={}){
    this.db=db;this.tailscale=tailscale;this.owner=owner;
    // Tables, the one-time copy and the file sync commit together: a failed start leaves no empty members table behind,
    // so the next start still copies google_accounts (pins and epochs).
    db.exec('BEGIN IMMEDIATE');
    try{
    const fresh=!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='members'").get();
    db.exec(`CREATE TABLE IF NOT EXISTS members (provider TEXT NOT NULL, key TEXT NOT NULL, id TEXT NOT NULL UNIQUE,
      email TEXT, name TEXT, sub TEXT, link TEXT, file_link TEXT, source TEXT NOT NULL DEFAULT 'app',
      active INTEGER NOT NULL DEFAULT 1, removed INTEGER NOT NULL DEFAULT 0, epoch INTEGER NOT NULL DEFAULT 0,
      added_by TEXT, added_at TEXT NOT NULL, PRIMARY KEY(provider,key));
    CREATE TABLE IF NOT EXISTS member_waiting (id TEXT PRIMARY KEY, provider TEXT NOT NULL, key TEXT NOT NULL, email TEXT,
      name TEXT, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, UNIQUE(provider,key));
    CREATE TABLE IF NOT EXISTS member_invites (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, note TEXT, link TEXT,
      created_by TEXT, created TEXT NOT NULL, expires TEXT NOT NULL, used TEXT, used_by TEXT)`);
      const add=(table,columns)=>{const have=new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c=>c.name));
        for(const c of columns)if(!have.has(c.split(' ')[0]))db.exec(`ALTER TABLE ${table} ADD COLUMN ${c}`);};
      // tf_*: the member's TestFlight invite (invited, failed with a reason, or manual when App Store Connect is not set up).
      add('members',['stale_link TEXT','tf_status TEXT','tf_reason TEXT','tf_at TEXT']);
      // A request to join: the note, when it was sent, whether the name was typed (not the provider's), and a decline.
      add('member_waiting',['note TEXT','requested_at TEXT','typed INTEGER NOT NULL DEFAULT 0','declined_at TEXT']);
      // The earlier google_accounts table (pins and epochs) is copied once and left in place.
      if(fresh&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='google_accounts'").get()){
        const link=db.prepare('PRAGMA table_info(google_accounts)').all().some(c=>c.name==='linked_login')?'linked_login':'NULL';
        db.exec(`INSERT OR IGNORE INTO members(provider,key,id,email,sub,link,file_link,source,active,epoch,added_at)
          SELECT 'google',email,lower(hex(randomblob(12))),email,sub,${link},${link},'file',active,epoch,'${new Date().toISOString()}' FROM google_accounts`);
      }
      this.#sync(file);
      this.#retire();
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
    this.row=db.prepare('SELECT * FROM members WHERE provider=? AND key=?');
    // Active members, and members whose linked Tailscale login was removed (the owner relinks or removes them).
    this.byId=db.prepare('SELECT * FROM members WHERE id=? AND (active=1 OR stale_link IS NOT NULL)');
  }

  // A file member that disappears from the file stops being a member (and loses any owner removal flag). A file entry
  // keeps the owner's removal; otherwise it (re)activates the account. A link in the file applies when the file
  // changes it, so a link the owner set at runtime survives restarts.
  #sync(file){
    const db=this.db,now=new Date().toISOString();
    const gone=db.prepare("UPDATE members SET active=0, removed=0, source='app', epoch=epoch+active WHERE provider='google' AND key=?");
    for(const {key} of db.prepare("SELECT key FROM members WHERE provider='google' AND source='file'").all())if(!file.has(key))gone.run(key);
    const get=db.prepare("SELECT * FROM members WHERE provider='google' AND key=?");
    const insert=db.prepare("INSERT INTO members(provider,key,id,email,link,file_link,source,added_by,added_at) VALUES ('google',?,?,?,?,?,'file','file',?)");
    const update=db.prepare("UPDATE members SET source='file', active=?, link=?, file_link=?, epoch=epoch+? WHERE provider='google' AND key=?");
    for(const [email,link] of file){
      const row=get.get(email);
      if(!row){insert.run(email,opaque(),email,link,link,now);continue;}
      const relink=row.file_link!==link||!row.active,next=relink?link:row.link;
      if(row.source==='file'&&row.removed){update.run(0,link,link,0,email);continue;}
      update.run(1,next,link,Number(!!row.active&&row.link!==null&&row.link!==next),email);
    }
  }

  // A link to a Tailscale login that is no longer invited ends the membership and its sessions for good: re-inviting
  // that login later must not revive them. Pending invites linked to it are revoked.
  #retire(){
    if(!this.tailscale)return;
    const retire=this.db.prepare('UPDATE members SET active=0, epoch=epoch+1, stale_link=link, link=NULL WHERE provider=? AND key=?');
    for(const r of this.db.prepare('SELECT provider,key,link FROM members WHERE active=1 AND link IS NOT NULL').all())
      if(!this.tailscale.has(r.link))retire.run(r.provider,r.key);
    const drop=this.db.prepare('DELETE FROM member_invites WHERE id=?');
    for(const i of this.db.prepare('SELECT id,link FROM member_invites WHERE used IS NULL AND link IS NOT NULL').all())
      if(!this.tailscale.has(i.link))drop.run(i.id);
  }
  #usable(row){return row&&row.active&&(!row.link||!this.tailscale||this.tailscale.has(row.link))?row:null;}
  #view(row){return !row?undefined:{login:row.link??(row.provider==='apple'?'apple:'+row.id.toLowerCase():row.key),epoch:row.epoch,provider:row.provider,key:row.key,id:row.id,email:row.email,name:row.name};}
  // Linking to the owner's login grants full owner rights, so only an explicit, confirmed relink may do it.
  #checkLink(link,allowOwner=false){
    if(link===null||link===undefined)return null;
    if(typeof link!=='string'||(this.tailscale&&!this.tailscale.has(link.toLowerCase())))throw failure(400,'Choose a Tailscale person to link.');
    if(this.owner&&link.toLowerCase()===this.owner&&!allowOwner)throw failure(400,'Link to the owner only by changing a member, after confirming.');
    return link.toLowerCase();
  }
  #transaction(work){this.db.exec('BEGIN IMMEDIATE');try{const value=work();this.db.exec('COMMIT');return value;}catch(e){this.db.exec('ROLLBACK');throw e;}}

  /** The active member a session subject names: {login, epoch, provider, key, id, email, name}. */
  member(subject){const [provider,key]=parse(subject);return provider?this.#view(this.#usable(this.row.get(provider,key))):undefined;}
  epoch(subject){return this.member(subject)?.epoch;}
  revoke(subject){const [provider,key]=parse(subject);if(provider)this.db.prepare('UPDATE members SET epoch=epoch+1 WHERE provider=? AND key=? AND active=1').run(provider,key);}
  /** Google accounts are pinned to the first subject that signs in with the email. */
  /** The Google subject an email is pinned to, whether or not it is a member now. */
  pinned(email){return this.row.get('google',email)?.sub??null;}
  acceptSubject(email,sub){return this.db.prepare("UPDATE members SET sub=? WHERE provider='google' AND key=? AND active=1 AND (sub IS NULL OR sub=?)").run(sub,email,sub).changes===1;}
  /** The logins members open (their own, or a linked Tailscale login). */
  logins(){return this.db.prepare('SELECT * FROM members WHERE active=1').all().filter(r=>this.#usable(r)).map(r=>this.#view(r).login);}
  /** Remembers a name for display (Apple sends it only on the first authorization). */
  remember(subject,{email,name}={}){const [provider,key]=parse(subject);
    this.db.prepare('UPDATE members SET email=coalesce(?,email), name=coalesce(name,?) WHERE provider=? AND key=?').run(clean(email,254)||null,clean(name,60)||null,provider,key);}

  list(){
    return this.db.prepare('SELECT * FROM members WHERE active=1 OR stale_link IS NOT NULL ORDER BY added_at,key').all()
      .filter(r=>r.stale_link||this.#usable(r)).map(r=>({id:r.id,provider:r.provider,
      ...(r.provider==='google'?{key:r.key}:{}),...(r.email?{email:r.email}:{}),...(r.name?{name:r.name}:{}),
      ...(r.name&&r.provider==='apple'?{selfReported:true}:{}),...(r.link?{link:r.link}:{}),...(r.stale_link?{staleLink:r.stale_link}:{}),
      ...(r.tf_status?{testflight:{status:r.tf_status,...(r.tf_reason?{reason:r.tf_reason}:{})}}:{}),
      source:r.source,addedAt:r.added_at}));
  }
  /** Adds (or restores) an account; clears an owner removal. */
  add({provider,key,email,name,link=null,by}){
    if(!['google','apple'].includes(provider)||typeof key!=='string'||!key||key.length>255)throw failure(400,'Invalid account.');
    if(provider==='google'&&!validEmail(key))throw failure(400,'Enter a Google email address.');
    link=this.#checkLink(link);
    const row=this.row.get(provider,key),now=new Date().toISOString();
    if(this.#usable(row))throw failure(409,'Already a member.');
    // The waiting list may hold the name Apple sent only with the first sign-in.
    const seen=this.db.prepare('SELECT email,name FROM member_waiting WHERE provider=? AND key=?').get(provider,key);
    email=clean(email,254)||seen?.email;name=clean(name,60)||seen?.name;
    if(row)this.db.prepare('UPDATE members SET active=1, removed=0, stale_link=NULL, link=?, email=coalesce(?,email), name=coalesce(?,name), added_by=?, added_at=? WHERE provider=? AND key=?')
      .run(link,clean(email,254)||null,clean(name,60)||null,by||null,now,provider,key);
    else this.db.prepare('INSERT INTO members(provider,key,id,email,name,link,source,added_by,added_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(provider,key,opaque(),clean(email,254)||null,clean(name,60)||null,link,'app',by||null,now);
    // A stale link on a reused row must not outlive this re-addition either.
    if(row?.active)this.db.prepare('UPDATE members SET epoch=epoch+1 WHERE provider=? AND key=?').run(provider,key);
    this.db.prepare('DELETE FROM member_waiting WHERE provider=? AND key=?').run(provider,key);
    return this.list().find(m=>m.id===this.row.get(provider,key).id);
  }
  /** Links a member to a Tailscale login (or unlinks). Changing or removing a link signs the member out. */
  setLink(id,link,{confirmOwner=false}={}){
    link=this.#checkLink(link,confirmOwner);
    const row=this.byId.get(id);if(!row||(!row.stale_link&&!this.#usable(row)))throw failure(404,'Member not found.');
    // A member retired for a stale link was already signed out; relinking restores them.
    this.db.prepare('UPDATE members SET active=1, stale_link=NULL, link=?, epoch=epoch+? WHERE id=?').run(link,Number(row.link!==null&&row.link!==link),id);
    return this.list().find(m=>m.id===id);
  }
  /** Ends membership and every session. A file-listed member stays removed until its file entry is removed. */
  remove(id){
    const row=this.byId.get(id);if(!row)throw failure(404,'Member not found.');
    this.db.prepare('UPDATE members SET active=0, removed=?, stale_link=NULL, epoch=epoch+1 WHERE id=?').run(Number(row.source==='file'),id);
  }

  /** Records a signed-in account that is not a member (newest kept, at most 200). */
  wait({provider,key,email,name},now=new Date().toISOString()){
    // A decline hides the account for 7 days; signing in after that lists it again.
    this.db.prepare(`INSERT INTO member_waiting(id,provider,key,email,name,first_seen,last_seen) VALUES (?,?,?,?,?,?,?) ON CONFLICT(provider,key) DO UPDATE SET
      email=coalesce(excluded.email,email), name=coalesce(name,excluded.name), last_seen=excluded.last_seen,
      declined_at=CASE WHEN declined_at<? THEN NULL ELSE declined_at END`)
      .run(opaque(),provider,key,clean(email,254)||null,clean(name,60)||null,now,now,new Date(Date.parse(now)-declineDays*86400000).toISOString());
    this.#cap();
  }
  // Plain sign-in attempts go first; requests and declines (with their cooldown) are kept unless they alone pass the cap.
  #cap(){this.db.prepare('DELETE FROM member_waiting WHERE id NOT IN (SELECT id FROM member_waiting ORDER BY (requested_at IS NOT NULL OR declined_at IS NOT NULL) DESC, last_seen DESC, rowid DESC LIMIT ?)').run(waitingCap);}
  /** A request to join from a signed-in non-member: 'member' (sign in instead), 'cooldown' (declined in the last 7 days:
   *  nothing recorded), 'updated' (requested in the last 24 hours: the note and name change, nobody is told again) or
   *  'new' (tell the owner). */
  request({provider,key,email,name,note,typed=false},now=Date.now()){
    return this.#transaction(()=>{
      if(this.member(subjectOf(provider,key)))return 'member';
      const w=this.db.prepare('SELECT * FROM member_waiting WHERE provider=? AND key=?').get(provider,key),at=new Date(now).toISOString();
      if(w?.declined_at&&Date.parse(w.declined_at)>now-declineDays*86400000)return 'cooldown';
      const fields=[clean(name,60)||w?.name||null,Number(!!typed&&!!clean(name,60)),clean(note,280)||null];
      if(w&&!w.declined_at&&w.requested_at&&Date.parse(w.requested_at)>now-86400000){
        this.db.prepare('UPDATE member_waiting SET name=?, typed=?, note=?, last_seen=? WHERE id=?').run(...fields,at,w.id);
        return 'updated';
      }
      this.db.prepare(`INSERT INTO member_waiting(id,provider,key,email,name,typed,note,requested_at,first_seen,last_seen) VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(provider,key) DO UPDATE SET email=coalesce(excluded.email,email), name=excluded.name, typed=excluded.typed,
        note=excluded.note, requested_at=excluded.requested_at, declined_at=NULL, last_seen=excluded.last_seen`)
        .run(opaque(),provider,key,clean(email,254)||null,...fields,at,at,at);
      this.#cap();
      return 'new';
    });
  }
  waiting(){
    return this.db.prepare('SELECT * FROM member_waiting WHERE declined_at IS NULL ORDER BY last_seen DESC').all().filter(w=>!this.member(subjectOf(w.provider,w.key))).map(w=>({id:w.id,provider:w.provider,
      ...(w.email?{email:w.email}:{}),...(w.name?{name:w.name}:{}),...(w.name&&(w.provider==='apple'||w.typed)?{selfReported:true}:{}),
      ...(w.requested_at?{requestedAt:w.requested_at}:{}),...(w.note?{note:w.note}:{}),lastSeen:w.last_seen}));
  }
  approve(id,{link=null,by}={}){
    const w=this.db.prepare('SELECT * FROM member_waiting WHERE id=?').get(id);if(!w)throw failure(404,'Not on the waiting list.');
    return this.#transaction(()=>{
      const row=this.row.get(w.provider,w.key);
      if(this.#usable(row)){this.db.prepare('DELETE FROM member_waiting WHERE id=?').run(id);return this.list().find(m=>m.id===row.id);}
      return this.add({provider:w.provider,key:w.key,email:w.email,name:w.name,link,by});
    });
  }
  /** Declines: hidden, and no new request is recorded for 7 days. */
  dismiss(id,now=Date.now()){
    if(!this.db.prepare('UPDATE member_waiting SET declined_at=?, requested_at=NULL, note=NULL WHERE id=? AND declined_at IS NULL').run(new Date(now).toISOString(),id).changes)
      throw failure(404,'Not on the waiting list.');
  }
  /** What a TestFlight invite needs: the active member's provider, email and name. */
  account(id){const r=this.byId.get(id);return r&&{id:r.id,provider:r.provider,email:r.email,name:r.name};}
  setTestflight(id,status,reason=null){
    this.db.prepare('UPDATE members SET tf_status=?, tf_reason=?, tf_at=? WHERE id=?').run(status,reason&&String(reason).slice(0,120),new Date().toISOString(),id);
  }

  /** A single-use invite link token, stored only as its SHA-256. */
  createInvite({link=null,note,by}={},now=Date.now()){
    link=this.#checkLink(link);
    const token=randomBytes(32).toString('base64url'),id=opaque(),expires=new Date(now+inviteDays*86400000).toISOString();
    this.db.prepare('DELETE FROM member_invites WHERE expires<?').run(new Date(now-30*86400000).toISOString());
    this.db.prepare('INSERT INTO member_invites(id,hash,note,link,created_by,created,expires) VALUES (?,?,?,?,?,?,?)')
      .run(id,hash(token),clean(note,200)||null,link,by||null,new Date(now).toISOString(),expires);
    return {id,token,expires};
  }
  invites(){
    return this.db.prepare('SELECT * FROM member_invites ORDER BY created DESC').all().map(i=>({id:i.id,...(i.note?{note:i.note}:{}),
      ...(i.link?{link:i.link}:{}),created:i.created,expires:i.expires,used:i.used,usedBy:i.used_by}));
  }
  revokeInvite(id){if(!this.db.prepare('DELETE FROM member_invites WHERE id=?').run(id).changes)throw failure(404,'Invite not found.');}
  /** The unused, unexpired invite for a token (its link must still be a Tailscale login). */
  invite(token,now=Date.now()){
    if(!isInviteToken(token))return null;
    const i=this.db.prepare('SELECT * FROM member_invites WHERE hash=? AND used IS NULL AND expires>?').get(hash(token),new Date(now).toISOString());
    return i&&(!i.link||!this.tailscale||this.tailscale.has(i.link))?i:null;
  }
  /** Spends a valid invite on an account that is not yet a member, making it one; the member, or null. */
  acceptInvite(token,{provider,key,email,name},now=Date.now()){
    return this.#transaction(()=>{
      const i=this.invite(token,now);if(!i)return null;
      const label=clean(email,254)||clean(name,60)||(provider==='apple'?'Apple account':key);
      if(!this.db.prepare('UPDATE member_invites SET used=?, used_by=? WHERE id=? AND used IS NULL').run(new Date(now).toISOString(),label,i.id).changes)return null;
      this.add({provider,key,email,name,link:i.link,by:i.created_by});
      return this.member(subjectOf(provider,key));
    });
  }
}
