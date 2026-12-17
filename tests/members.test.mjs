import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {Members} from '../lib/members.mjs';

const owner='owner@github',file=(...entries)=>new Map(entries.map(e=>Array.isArray(e)?e:[e,null]));

test('invite links are single use, expire after seven days, can be revoked and are stored only as a hash',()=>{
  const db=new DatabaseSync(':memory:'),members=new Members(db,{tailscale:new Set([owner])}),now=Date.now();
  const invite=members.createInvite({note:'Sam',by:owner},now);
  assert.match(invite.token,/^[A-Za-z0-9_-]{43}$/);
  assert.equal(Date.parse(invite.expires)-now,7*86400000);
  const stored=JSON.stringify(db.prepare('SELECT * FROM member_invites').all());
  assert.ok(!stored.includes(invite.token),'the token itself is never stored');
  assert.ok(!JSON.stringify(members.invites()).includes(invite.token));
  assert.deepEqual(Object.keys(members.invites()[0]).sort(),['created','expires','id','note','used','usedBy']);
  const sam={provider:'apple',key:'001.sam',name:'Sam Hiker'};
  assert.equal(members.acceptInvite(invite.token,sam,now+7*86400000),null,'expired');
  const member=members.acceptInvite(invite.token,sam,now+1000);
  assert.match(member.login,/^apple:[a-z0-9_-]{16}$/,'an Apple library is named by an opaque id, never the Apple subject');
  assert.equal(members.acceptInvite(invite.token,{provider:'google',key:'other@example.com'},now+2000),null,'used');
  assert.equal(members.invite(invite.token,now+2000),null);
  assert.equal(members.invites()[0].usedBy,'Sam Hiker');assert.ok(members.invites()[0].used);
  const revoked=members.createInvite({},now);
  members.revokeInvite(revoked.id);
  assert.equal(members.acceptInvite(revoked.token,{provider:'google',key:'late@example.com'},now),null,'revoked');
  assert.throws(()=>members.revokeInvite(revoked.id),{status:404});
  assert.equal(members.invite('not-a-token'),null);
  const linked=members.createInvite({link:owner},now);
  assert.equal(members.acceptInvite(linked.token,{provider:'google',key:'mine@example.com',email:'mine@example.com'},now).login,owner);
  assert.throws(()=>members.createInvite({link:'stranger@github'}),{status:400});
  // A link whose Tailscale login was removed is no longer a valid invite.
  const stale=members.createInvite({link:owner},now);
  const after=new Members(db,{tailscale:new Set()});
  assert.equal(after.acceptInvite(stale.token,{provider:'google',key:'x@example.com'},now),null);
});

test('the waiting list keeps the newest 200 accounts and approval makes a member',()=>{
  const members=new Members(new DatabaseSync(':memory:'),{tailscale:new Set([owner])}),base=Date.parse('2026-12-01T00:00:00Z');
  for(let i=0;i<205;i++)members.wait({provider:'google',key:`p${i}@example.com`,email:`p${i}@example.com`},new Date(base+i*1000).toISOString());
  let waiting=members.waiting();
  assert.equal(waiting.length,200);
  assert.equal(waiting[0].email,'p204@example.com');assert.ok(!waiting.some(w=>w.email==='p4@example.com'));
  members.wait({provider:'apple',key:'001.a',name:'Ann'});
  members.wait({provider:'apple',key:'001.a',email:'ann@example.com',name:'Later'});
  waiting=members.waiting();
  const ann=waiting[0];
  assert.deepEqual({provider:ann.provider,name:ann.name,email:ann.email},{provider:'apple',name:'Ann',email:'ann@example.com'});
  assert.ok(!JSON.stringify(waiting).includes('001.a'),'Apple subjects stay private');
  const member=members.approve(ann.id,{link:owner,by:owner});
  assert.equal(member.link,owner);assert.equal(member.key,undefined);
  assert.equal(members.member('apple:001.a').login,owner);
  assert.ok(!members.waiting().some(w=>w.id===ann.id));
  members.dismiss(members.waiting()[0].id);
  assert.equal(members.waiting().length,198);
  assert.throws(()=>members.dismiss('missing'),{status:404});
});

test('removal and relinking end sessions, and a removed file member stays removed until its file entry goes',()=>{
  const db=new DatabaseSync(':memory:'),tailscale=new Set([owner]);
  let members=new Members(db,{file:file('file@example.com'),tailscale});
  const listed=members.list().find(m=>m.key==='file@example.com');
  assert.equal(listed.source,'file');
  members.remove(listed.id);
  assert.equal(members.member('file@example.com'),undefined);
  members=new Members(db,{file:file('file@example.com'),tailscale});
  assert.equal(members.member('file@example.com'),undefined,'the removal survives a restart');
  members=new Members(db,{file:file(),tailscale});
  members=new Members(db,{file:file('file@example.com'),tailscale});
  assert.equal(members.member('file@example.com').epoch,1,'removing then re-adding the file entry invites again');
  const added=members.add({provider:'google',key:'app@example.com',email:'app@example.com',by:owner});
  assert.equal(added.source,'app');
  assert.throws(()=>members.add({provider:'google',key:'app@example.com'}),{status:409});
  assert.throws(()=>members.add({provider:'google',key:'Not an email'}),{status:400});
  members=new Members(db,{file:file('file@example.com'),tailscale});
  assert.equal(members.member('app@example.com').epoch,0,'members added in the app survive restarts');
  members.setLink(added.id,owner);
  assert.equal(members.member('app@example.com').login,owner);assert.equal(members.member('app@example.com').epoch,0);
  members=new Members(db,{file:file('file@example.com'),tailscale});
  assert.equal(members.member('app@example.com').login,owner,'a runtime link survives restarts');
  members.setLink(added.id,null);
  assert.equal(members.member('app@example.com').epoch,1,'unlinking signs out');
  assert.throws(()=>members.setLink(added.id,'stranger@github'),{status:400});
  members.remove(added.id);
  assert.equal(members.member('app@example.com'),undefined);
  assert.throws(()=>members.remove(added.id),{status:404});
  assert.ok(!members.logins().includes('app@example.com'));
  // An owner-removed file member who is approved again is a member again.
  const again=members.list().find(m=>m.key==='file@example.com');members.remove(again.id);
  members.wait({provider:'google',key:'file@example.com',email:'file@example.com'});
  members.approve(members.waiting()[0].id);
  assert.ok(members.member('file@example.com'));
  members=new Members(db,{file:file('file@example.com'),tailscale});
  assert.ok(members.member('file@example.com'),'approval clears the removal');
});

test('a member linked to a removed Tailscale login stops being a member',()=>{
  const db=new DatabaseSync(':memory:');
  let members=new Members(db,{tailscale:new Set([owner])});
  members.add({provider:'apple',key:'001.b',link:owner});
  assert.deepEqual(members.logins(),[owner]);
  members=new Members(db,{tailscale:new Set()});
  assert.equal(members.member('apple:001.b'),undefined);assert.deepEqual(members.logins(),[]);
});

test('a member linked to a removed Tailscale login is retired for good, shown to the owner and can be relinked',()=>{
  const db=new DatabaseSync(':memory:'),friend='friend@github';
  let members=new Members(db,{tailscale:new Set([owner,friend])});
  const added=members.add({provider:'google',key:'linked@example.com',email:'linked@example.com',link:friend});
  const pending=members.createInvite({link:friend});
  const before=members.member('linked@example.com').epoch;
  members=new Members(db,{tailscale:new Set([owner])});
  assert.equal(members.member('linked@example.com'),undefined);
  const listed=members.list().find(m=>m.id===added.id);
  assert.equal(listed.staleLink,friend);assert.equal(listed.link,undefined);
  assert.equal(db.prepare('SELECT count(*) AS n FROM member_invites WHERE id=?').get(pending.id).n,0,'pending invites to that login are revoked');
  members=new Members(db,{tailscale:new Set([owner,friend])});
  assert.equal(members.member('linked@example.com'),undefined,'re-inviting the login does not revive the member');
  assert.equal(members.invite(pending.token),null);
  const row=db.prepare("SELECT epoch FROM members WHERE key='linked@example.com'").get();
  assert.equal(row.epoch,before+1,'old sessions stay revoked');
  members.setLink(added.id,friend);
  assert.equal(members.member('linked@example.com').login,friend);
  assert.equal(members.list().find(m=>m.id===added.id).staleLink,undefined);
  members=new Members(db,{tailscale:new Set([owner])});
  members.remove(added.id);
  assert.equal(members.list().find(m=>m.id===added.id),undefined);
});

test('a failed first start leaves no members table, so the next start still copies Google pins and epochs',()=>{
  const db=new DatabaseSync(':memory:'),email='pinned@example.com';
  db.exec('CREATE TABLE google_accounts(email TEXT PRIMARY KEY,sub TEXT,epoch INTEGER DEFAULT 0,active INTEGER DEFAULT 1,linked_login TEXT)');
  db.prepare('INSERT INTO google_accounts(email,sub,epoch) VALUES (?,?,?)').run(email,'pin',3);
  assert.throws(()=>new Members(db,{file:new Map([[null,null]])}));
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='members'").get().n,0);
  const members=new Members(db,{file:file(email)});
  assert.equal(members.epoch(email),3);
  assert.equal(members.acceptSubject(email,'other'),false);assert.equal(members.pinned(email),'pin');
});

test('only a confirmed change to an existing member links it to the owner',()=>{
  const members=new Members(new DatabaseSync(':memory:'),{tailscale:new Set([owner,'friend@github']),owner});
  assert.throws(()=>members.createInvite({link:owner}),{status:400});
  assert.throws(()=>members.add({provider:'google',key:'a@example.com',link:owner}),{status:400});
  members.wait({provider:'apple',key:'001.w',name:'Typed Name',email:'relay@privaterelay.appleid.com'});
  const waiting=members.waiting()[0];
  assert.deepEqual([waiting.name,waiting.email,waiting.selfReported],['Typed Name','relay@privaterelay.appleid.com',true]);
  assert.throws(()=>members.approve(waiting.id,{link:owner}),{status:400});
  const added=members.approve(waiting.id,{link:'friend@github'});
  assert.throws(()=>members.setLink(added.id,owner),{status:400});
  assert.equal(members.setLink(added.id,owner,{confirmOwner:true}).link,owner);
});
