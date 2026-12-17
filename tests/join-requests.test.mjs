import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHmac,generateKeyPairSync,verify} from 'node:crypto';
import {writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Members} from '../lib/members.mjs';
import {signRequest,verifyRequest} from '../lib/google-auth.mjs';
import {JoinAlerts} from '../lib/join-alerts.mjs';
import {TestFlight,splitName} from '../lib/testflight.mjs';

const secret='s'.repeat(32),who={provider:'google',key:'ask@example.com',email:'ask@example.com',name:'Asking Person'};

test('request tokens carry only the verified identity: forged, expired or re-signed for another identity are refused',t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const token=signRequest(secret,who);
  assert.deepEqual(verifyRequest(token,secret),who);
  const [payload,mac]=token.split('.');
  const other=Buffer.from(JSON.stringify({...JSON.parse(Buffer.from(payload,'base64url')),k:'victim@example.com',e:'victim@example.com'})).toString('base64url');
  assert.equal(verifyRequest(other+'.'+mac,secret),null,'another identity under the same signature');
  assert.equal(verifyRequest(token,'t'.repeat(32)),null);
  assert.equal(verifyRequest(payload+'.'+createHmac('sha256',secret).update('oauth|'+payload).digest('hex'),secret),null,'a signature for another purpose');
  for(const bad of [undefined,'',payload,token+'.x','x'.repeat(3000)])assert.equal(verifyRequest(bad,secret),null);
  t.mock.timers.tick(15*60000);
  assert.equal(verifyRequest(token,secret),null,'expired after 15 minutes');
});

test('requests: new, updated within a day, declined for a week, members sign in instead, newest 200 kept',()=>{
  const members=new Members(new DatabaseSync(':memory:'),{tailscale:new Set(['owner@github'])}),day=86400000;
  let now=Date.parse('2026-12-01T00:00:00Z');
  assert.equal(members.request({...who,note:'Hi'},now),'new');
  assert.equal(members.request({...who,note:'Hello again'},now+1000),'updated');
  let entry=members.waiting()[0];
  assert.deepEqual([entry.note,entry.name,entry.selfReported,entry.email],['Hello again','Asking Person',undefined,'ask@example.com']);
  assert.ok(entry.requestedAt);
  assert.equal(members.request({...who,name:'Typed Name',typed:true},now+2000),'updated');
  assert.equal(members.waiting()[0].selfReported,true,'a typed Google name is self-reported');
  assert.equal(members.request(who,now+day+1),'new','a day later the owner is told again');
  members.dismiss(members.waiting()[0].id,now+day+2);
  assert.equal(members.waiting().length,0);
  assert.equal(members.request({...who,note:'Please'},now+3*day),'cooldown');
  assert.equal(members.waiting().length,0,'nothing recorded during the cooldown');
  members.wait({provider:'google',key:who.key,email:who.email},new Date(now+4*day).toISOString());
  assert.equal(members.waiting().length,0,'signing in again does not end the cooldown');
  assert.equal(members.request(who,now+9*day),'new','after 7 days they can ask again');
  entry=members.waiting()[0];assert.equal(entry.note,undefined);
  members.approve(entry.id);
  assert.equal(members.request(who,now+9*day+1),'member');
  for(let i=0;i<205;i++)members.request({provider:'apple',key:'00'+i,name:'P'+i},now+10*day+i);
  assert.equal(members.waiting().length,200);
  assert.ok(members.waiting().every(w=>w.selfReported),'Apple names are self-reported');
});

test('join alerts push only the name to the owner, at most 20 an hour, and drop gone devices',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE push_tokens(token TEXT PRIMARY KEY,owner TEXT NOT NULL,env TEXT NOT NULL,updated TEXT NOT NULL)');
  const insert=db.prepare('INSERT INTO push_tokens VALUES (?,?,?,?)'),at=new Date(Date.now()-1000).toISOString();
  insert.run('aa'.repeat(32),'owner@github','production',at);insert.run('bb'.repeat(32),'owner@github','sandbox',at);insert.run('cc'.repeat(32),'other@github','production',at);
  const sent=[];
  const apns={send:async (token,env,message)=>{sent.push({token,env,message});return token.startsWith('bb')?{status:410,reason:'Unregistered'}:{status:200};}};
  assert.equal(await new JoinAlerts({db,apns:null,owner:'owner@github'}).notify('X'),0);
  const alerts=new JoinAlerts({db,apns,owner:'owner@github',log:{warn(){}}});
  assert.equal(await alerts.notify('Sam  Hiker'),1);
  assert.deepEqual(sent.map(s=>s.token[0]),['a','b']);
  assert.deepEqual(sent[0].message,{title:'Route Crafter',body:'Sam Hiker asked to join Route Crafter.',data:{open:'members'}});
  assert.equal(db.prepare('SELECT count(*) AS n FROM push_tokens').get().n,2,'the unregistered device is dropped');
  for(let i=0;i<19;i++)await alerts.notify('P'+i);
  const before=sent.length;
  assert.equal(await alerts.notify('Too many'),0);assert.equal(sent.length,before);
  t.mock.timers.tick(3600001);
  assert.equal(await alerts.notify('Later'),1);
});

function ascSetup(t,reply){
  const {privateKey,publicKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const calls=[];
  const tf=new TestFlight({key:privateKey,keyId:'ABCDE12345',issuerId:'11111111-2222-3333-4444-555555555555',groupId:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    fetch:async (url,options)=>{calls.push({url,options,body:options.body&&JSON.parse(options.body)});return reply(url,options,calls.length);}});
  return {tf,calls,publicKey};
}

test('TestFlight invites sign an App Store Connect token and add the tester to the beta group',async t=>{
  const {tf,calls,publicKey}=ascSetup(t,()=>new Response(null,{status:201}));
  assert.deepEqual(await tf.invite({email:'sam@example.com',name:'Sam van Hiker'}),{status:'invited'});
  const call=calls[0];
  assert.equal(call.url,'https://api.appstoreconnect.apple.com/v1/betaTesters');
  assert.deepEqual(call.body.data.attributes,{email:'sam@example.com',firstName:'Sam van',lastName:'Hiker'});
  assert.deepEqual(call.body.data.relationships.betaGroups.data,[{type:'betaGroups',id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'}]);
  assert.ok(call.options.signal);assert.equal(call.options.redirect,'error');
  const [head,claims,signature]=call.options.headers.authorization.slice(7).split('.');
  const h=JSON.parse(Buffer.from(head,'base64url')),c=JSON.parse(Buffer.from(claims,'base64url'));
  assert.deepEqual(h,{alg:'ES256',kid:'ABCDE12345',typ:'JWT'});
  assert.equal(c.aud,'appstoreconnect-v1');assert.equal(c.iss,'11111111-2222-3333-4444-555555555555');assert.equal(c.exp-c.iat,1200);
  assert.ok(verify('SHA256',Buffer.from(head+'.'+claims),{key:publicKey,dsaEncoding:'ieee-p1363'},Buffer.from(signature,'base64url')));
  assert.deepEqual(splitName('Cher'),{firstName:'Cher',lastName:''});
});

test('an existing tester counts as invited once in the group; failures report a short reason without secrets',async t=>{
  const existing=ascSetup(t,(url,options,n)=>n===1?Response.json({errors:[{code:'ENTITY_ERROR.ATTRIBUTE.INVALID.DUPLICATE'}]},{status:409})
    :n===2?Response.json({data:[{id:'tester-1',type:'betaTesters'}]}):new Response(null,{status:204}));
  assert.deepEqual(await existing.tf.invite({email:'old@example.com',name:'Old'}),{status:'invited'});
  assert.match(existing.calls[1].url,/\/betaTesters\?limit=2&filter\[email\]=old%40example\.com$/);
  assert.equal(existing.calls[2].url,'https://api.appstoreconnect.apple.com/v1/betaGroups/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/relationships/betaTesters');
  assert.deepEqual(existing.calls[2].body,{data:[{type:'betaTesters',id:'tester-1'}]});
  const failing=ascSetup(t,()=>Response.json({errors:[{code:'FORBIDDEN_ERROR'}]},{status:403}));
  const failed=await failing.tf.invite({email:'x@example.com',name:'X'});
  assert.deepEqual(failed,{status:'failed',reason:'App Store Connect 403 FORBIDDEN_ERROR'});
  const down=ascSetup(t,()=>{throw Object.assign(Error('timeout'),{name:'TimeoutError'});});
  assert.deepEqual(await down.tf.invite({email:'x@example.com'}),{status:'failed',reason:'App Store Connect timed out'});
  assert.deepEqual(await down.tf.invite({}),{status:'failed',reason:'No email address'});
});

test('App Store Connect settings must all be present and well formed',t=>{
  const dir=mkdtempSync(join(tmpdir(),'rc-asc-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'AuthKey.p8');
  writeFileSync(path,generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey.export({format:'pem',type:'pkcs8'}));
  const log=t.mock.method(console,'error',()=>{});
  const env={ASC_KEY_PATH:path,ASC_KEY_ID:'ABCDE12345',ASC_ISSUER_ID:'11111111-2222-3333-4444-555555555555',ASC_BETA_GROUP_ID:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'};
  assert.ok(TestFlight.fromEnv(env));
  assert.equal(TestFlight.fromEnv({...env,ASC_BETA_GROUP_ID:''}),null);
  for(const bad of [{ASC_KEY_ID:'abc'},{ASC_ISSUER_ID:'nope'},{ASC_BETA_GROUP_ID:'x/y'},{ASC_KEY_PATH:join(dir,'missing.p8')}])assert.equal(TestFlight.fromEnv({...env,...bad}),null);
  assert.ok(log.mock.calls.every(c=>!String(c.arguments[0]).includes('BEGIN')));
});

test('typed names lose control, format and bidi characters before reaching the owner', async () => {
  const {clean}=await import('../lib/members.mjs');
  assert.equal(clean('Ma‮ria​ \u0007Halki adakis',60),'Maria Halkiadakis');
  assert.equal(clean('  Apple‍  Support ',60),'Apple Support');
});
