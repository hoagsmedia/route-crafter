import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {signSession,verifySession} from '../lib/google-auth.mjs';
import {GoogleAccounts,googleMembership} from '../lib/google-accounts.mjs';

test('subject pins and per-email epochs survive restarts, removal and re-invitation',t=>{
  const dir=mkdtempSync(join(tmpdir(),'rc-google-accounts-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'accounts.sqlite'),a='a@example.com',b='b@example.com';
  function restart(emails){
    const db=new DatabaseSync(file);
    return {db,accounts:new GoogleAccounts(db,new Set(emails))};
  }

  let {db,accounts}=restart([a,b]);
  assert.ok(accounts.acceptSubject(a,'original'));
  accounts.revoke(a);
  assert.equal(accounts.epoch(a),1);assert.equal(accounts.epoch(b),0);
  db.close();

  ({db,accounts}=restart([b]));
  assert.equal(accounts.epoch(a),undefined);assert.equal(accounts.acceptSubject(a,'original'),false);
  db.close();

  ({db,accounts}=restart([a,b]));
  assert.equal(accounts.epoch(a),2);assert.equal(accounts.epoch(b),0);
  assert.equal(accounts.acceptSubject(a,'replacement'),false);
  assert.ok(accounts.acceptSubject(a,'original'));
  db.close();
});

test('links respect both lists and isolate pins and revocations across changes',()=>{
  const db=new DatabaseSync(':memory:'),a='one@example.com',b='two@example.com',owner='owner@github';
  const links=a+'='+owner+','+b+'='+owner;
  const restart=(config=links,tail=[owner],emails=[a,b])=>new GoogleAccounts(db,googleMembership(new Set(emails),new Set(tail),config));
  let accounts=restart();
  assert.ok(accounts.acceptSubject(a,'first'));assert.ok(accounts.acceptSubject(b,'second'));
  assert.equal(accounts.member(a).login,owner);
  const token=signSession(a,'secret',0);
  accounts=restart(b+'='+owner);
  assert.equal(verifySession(token,'secret',accounts),null);
  assert.equal(accounts.member(a).login,a);assert.equal(accounts.epoch(b),0);
  accounts=restart(links,[]);
  assert.equal(accounts.epoch(b),undefined);assert.equal(accounts.epoch(a),undefined);
  accounts=restart(links,[owner],[a]);
  assert.equal(accounts.epoch(b),undefined);
  assert.equal(accounts.acceptSubject(a,'second'),false);
  accounts=restart();
  assert.equal(accounts.epoch(b),1);
  assert.ok(accounts.acceptSubject(b,'second'));
  const renewed=signSession(b,'secret',1);
  restart(links,[owner],[a]);
  assert.equal(verifySession(renewed,'secret',restart()),null);
  db.close();
});

test('an existing session follows a new link, but cannot survive replacement or unlinking',()=>{
  const db=new DatabaseSync(':memory:'),email='member@example.com',owner='owner@github';
  db.exec("CREATE TABLE google_accounts(email TEXT PRIMARY KEY,sub TEXT,epoch INTEGER DEFAULT 0,active INTEGER DEFAULT 1)");
  db.prepare('INSERT INTO google_accounts(email,sub,epoch) VALUES (?,?,?)').run(email,'pin',4);
  const start=target=>new GoogleAccounts(db,googleMembership(new Set([email]),new Set([owner,email]),target?email+'='+target:''));
  const token=signSession(email,'secret',4);
  assert.equal(verifySession(token,'secret',start()).login,email);
  const linked=start(owner);
  assert.equal(verifySession(token,'secret',linked).login,owner);
  assert.equal(linked.acceptSubject(email,'different'),false);
  const changed=start(email);
  assert.equal(verifySession(token,'secret',changed),null);
  assert.equal(changed.epoch(email),5);
  assert.equal(start().epoch(email),6);
  db.close();
});
