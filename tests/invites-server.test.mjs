import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {appleKeys,hashed} from './support/apple.mjs';

// The production listeners together: owner-only Members API, invite links, Sign in with Apple and the waiting list.
test('owner manages members, invites and the waiting list; Apple and Google sign-ins honor them',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rc-invites-')),socket=join(dir,'http.sock');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const owner='owner@example.com',friend='friend@example.com',host='trails.example',proxySecret='p'.repeat(32);
  Object.assign(process.env,{AUTH_MODE:'tailscale',DATA_DIR:dir,SOCKET_PATH:socket,TAILSCALE_ALLOWED_LOGINS:owner+','+friend,
    GOOGLE_ALLOWED_EMAILS:'member@gmail.com,linked@gmail.com',GOOGLE_LINKS:'linked@gmail.com='+owner,
    OWNER_LOGIN:owner,PUBLIC_ORIGIN:'https://private.example',PROXY_SECRET:proxySecret,PROXY_PORT:'3410',
    PUBLIC_PORT:'3420',PUBLIC_GOOGLE_ORIGIN:'https://'+host,SESSION_SECRET:'s'.repeat(32),GOOGLE_CLIENT_SECRET:'test',GOOGLE_CLIENT_ID:'client'});
  const listeners=new Map();
  t.mock.method(http.Server.prototype,'listen',function(port){listeners.set(port,this.listeners('request')[0]);return this;});
  const apple=appleKeys('apple-key');
  let nonce,googleEmail,googleSub=null,googleRequests=[];
  t.mock.method(globalThis,'fetch',async (endpoint,options)=>{
    if(endpoint==='https://appleid.apple.com/auth/keys')return Response.json(apple.jwks());
    assert.equal(endpoint,'https://oauth2.googleapis.com/token');
    googleRequests.push(String(options.body));
    const payload={sub:googleSub??'sub-'+googleEmail,email:googleEmail,name:'Google '+googleEmail.split('@')[0],email_verified:true,aud:'client',iss:'https://accounts.google.com',nonce,exp:Date.now()/1000+100};
    return Response.json({id_token:'h.'+Buffer.from(JSON.stringify(payload)).toString('base64url')+'.s'});
  });
  await import('../server.mjs');
  async function call(port,url,{headers={},method='GET',body}={}){
    const req=Object.assign(Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]),{url,method,headers:{host,...headers},socket:{remoteAddress:port===socket?undefined:'127.0.0.1'}});
    const res=Object.assign(new EventEmitter(),{req,headers:{},setHeader(k,v){this.headers[k]=v;},writeHead(status,headers){this.status=status;Object.assign(this.headers,headers);},write(){},end(bytes){this.body=bytes&&String(bytes);}});
    await listeners.get(port)(req,res);
    res.json=()=>JSON.parse(res.body);
    return res;
  }
  // Google sign-in through the real start and callback; resolves to the callback response.
  async function google(email,query=''){
    googleEmail=email;
    const start=await call(3420,'/auth/google/start?'+query);
    const location=new URL(start.headers.Location);nonce=location.searchParams.get('nonce');
    const res=await call(3420,'/auth/google/callback?code=c&state='+location.searchParams.get('state'),{headers:{cookie:start.headers['Set-Cookie'].split(';')[0]}});
    res.start=start;return res;
  }
  const cookieOf=res=>({cookie:res.headers['Set-Cookie'][1].split(';')[0]});
  const tail=login=>({'tailscale-user-login':login}),caddy=login=>({'x-rc-proxy':proxySecret,'x-tailnet-login':login});
  const appleSignIn=(claims={},body={},headers={})=>{const raw='nonce-'+Math.random().toString(36).slice(2).padEnd(16,'x');
    return call(3420,'/auth/apple/token',{method:'POST',headers,body:{identityToken:apple.token({nonce:hashed(raw),...claims}),nonce:raw,...body}});};

  const asOwner=tail(owner),member=cookieOf(await google('member@gmail.com')),linked=cookieOf(await google('linked@gmail.com'));

  // The association file and the public sign-in pages exist only on the public listener.
  const aasa=await call(3420,'/.well-known/apple-app-site-association');
  assert.equal(aasa.status,200);assert.equal(aasa.headers['Content-Type'],'application/json');
  assert.deepEqual(aasa.json().applinks.details[0],{appIDs:['YOURTEAMID.com.example.routecrafter'],components:[{'/':'/invite/*'}]});
  for(const port of [socket,3410]){
    for(const path of ['/.well-known/apple-app-site-association','/invite/'+'a'.repeat(43)])
      assert.equal((await call(port,path,{headers:port===socket?asOwner:caddy(owner)})).status,404,path);
    assert.equal((await call(port,'/auth/apple/token',{method:'POST',body:{}})).status,404);
  }

  // Owner routes: the owner on every listener (and a Google account linked to the owner); nobody else.
  const routes=[['GET','members'],['POST','members'],['PATCH','members/x'],['DELETE','members/x'],['POST','waiting/x/approve'],
    ['DELETE','waiting/x'],['GET','invites'],['POST','invites'],['DELETE','invites/x']];
  for(const [method,path] of routes){
    for(const [port,headers] of [[3420,member],[socket,tail(friend)],[3410,caddy(friend)]])
      assert.equal((await call(port,'/api/owner/'+path,{method,headers,body:{}})).status,403,method+' '+path);
    assert.equal((await call(3420,'/api/owner/'+path,{method,body:{}})).status,401);
  }
  for(const [port,headers] of [[socket,asOwner],[3410,caddy(owner)],[3420,linked]])
    assert.equal((await call(port,'/api/owner/members',{headers})).status,200);
  assert.equal((await call(socket,'/api/session',{headers:asOwner})).json().owner,true);
  assert.equal((await call(3420,'/api/session',{headers:linked})).json().owner,true);
  const memberSession=(await call(3420,'/api/session',{headers:member})).json();
  assert.equal(memberSession.owner,false);assert.equal(memberSession.provider,'google');assert.equal(memberSession.auth,'google');
  assert.equal((await call(3410,'/api/session',{headers:caddy(friend)})).json().owner,false);

  let list=(await call(socket,'/api/owner/members',{headers:asOwner})).json();
  assert.deepEqual(list.logins,[owner,friend]);assert.deepEqual(list.tailscale.map(p=>p.login),[owner,friend]);
  assert.deepEqual(list.members.map(m=>[m.key,m.source,m.link??null]),[['linked@gmail.com','file',owner],['member@gmail.com','file',null]]);

  // An invite link: the Google flow carries it in the signed cookie only, and it works once.
  const created=(await call(socket,'/api/owner/invites',{method:'POST',headers:asOwner,body:{note:'Newbie'}})).json();
  assert.match(created.url,/^https:\/\/trails\.example\/invite\/[A-Za-z0-9_-]{43}$/);
  const token=created.url.split('/').pop();
  const page=await call(3420,'/invite/'+token);
  assert.equal(page.status,200);assert.match(page.body,/You&#39;re invited to Route Crafter\.|You're invited to Route Crafter\./);
  assert.ok(page.body.includes('href="/auth/google/start?invite='+token+'"'));
  // Invite links open the app as Universal Links from Messages or Mail; the page never offers a custom-scheme link.
  assert.ok(!page.body.includes('routecrafter://'));
  assert.equal(page.headers['Cache-Control'],'no-store');assert.equal(page.headers['Referrer-Policy'],'same-origin');
  assert.match(page.headers['Content-Security-Policy'],/default-src 'none'/);
  const joined=await google('newbie@gmail.com','invite='+token);
  assert.ok(!joined.start.headers.Location.includes(token),'Google never sees the invite');
  assert.ok(!googleRequests.some(body=>body.includes(token)));
  assert.equal(joined.status,302);
  const newbie=cookieOf(joined);
  assert.equal((await call(3420,'/api/session',{headers:newbie})).json().user.login,'newbie@gmail.com');
  assert.ok((await call(socket,'/api/members',{headers:asOwner})).json().some(p=>p.login==='newbie@gmail.com'),'new members can be shared with');
  const spent=await call(3420,'/invite/'+token);
  assert.equal(spent.status,410);assert.match(spent.body,/This invite link has expired\./);
  assert.equal((await call(3420,'/invite/garbage')).status,410);
  const second=await google('second@gmail.com','invite='+token);
  assert.equal(second.status,403,'a used invite admits nobody else');
  const invites=(await call(socket,'/api/owner/invites',{headers:asOwner})).json();
  assert.equal(invites[0].usedBy,'newbie@gmail.com');assert.ok(!JSON.stringify(invites).includes(token));

  // Sign in with Apple: not invited → waiting list; an invite (linked to a Tailscale login) → a session.
  const refused=await appleSignIn({},{name:{givenName:'Ada',familyName:'Apple'}});
  assert.equal(refused.status,403);assert.equal(refused.json().outcome,'invitedOnly');assert.equal(refused.json().name,'Ada Apple');assert.match(refused.json().request,/^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/);
  assert.equal((await appleSignIn({nonce:hashed('a-different-nonce')})).status,400);
  assert.equal((await appleSignIn({aud:'com.example.other'})).status,400);
  list=(await call(socket,'/api/owner/members',{headers:asOwner})).json();
  const ada=list.waiting.find(w=>w.provider==='apple');
  assert.equal(ada.name,'Ada Apple');assert.ok(list.waiting.some(w=>w.email==='second@gmail.com'));
  assert.ok(!JSON.stringify(list).includes('001234.abcdef.0001'),'Apple subjects stay on the server');
  const appleInvite=(await call(3420,'/api/owner/invites',{method:'POST',headers:linked,body:{link:friend}})).json();
  assert.equal((await call(socket,'/api/owner/invites',{method:'POST',headers:asOwner,body:{link:'stranger@example.com'}})).status,400);
  const accepted=await appleSignIn({},{invite:appleInvite.url.split('/').pop()});
  assert.equal(accepted.status,200,accepted.body);
  const appleSession={authorization:'Bearer '+accepted.json().session};
  const appleMe=(await call(3420,'/api/session',{headers:appleSession})).json();
  assert.equal(appleMe.user.login,friend);assert.equal(appleMe.provider,'apple');assert.equal(appleMe.auth,'google');assert.equal(appleMe.owner,false);
  list=(await call(socket,'/api/owner/members',{headers:asOwner})).json();
  const appleMember=list.members.find(m=>m.provider==='apple');
  assert.deepEqual({name:appleMember.name,link:appleMember.link,source:appleMember.source,key:appleMember.key},{name:'Ada Apple',link:friend,source:'app',key:undefined});
  assert.ok(!list.waiting.some(w=>w.provider==='apple'),'joining leaves the waiting list');
  assert.equal((await appleSignIn()).status,200,'a member signs in again without an invite');

  // Removing a member ends their sessions at once; unlinking signs out too.
  assert.equal((await call(socket,'/api/owner/members/'+appleMember.id,{method:'DELETE',headers:asOwner})).status,200);
  assert.equal((await call(3420,'/api/session',{headers:appleSession})).status,401);
  assert.equal((await appleSignIn()).status,403);
  const fileMember=list.members.find(m=>m.key==='member@gmail.com');
  assert.equal((await call(3420,'/api/owner/members/'+fileMember.id,{method:'DELETE',headers:linked})).status,200);
  assert.equal((await call(3420,'/api/session',{headers:member})).status,401);
  assert.equal((await google('member@gmail.com')).status,403,'a removed file member is not let back in by the file');

  // Approving from the waiting list, adding by email, and linking.
  const waiting=(await call(socket,'/api/owner/members',{headers:asOwner})).json().waiting.find(w=>w.email==='second@gmail.com');
  const approved=await call(socket,'/api/owner/waiting/'+waiting.id+'/approve',{method:'POST',headers:asOwner,body:{}});
  assert.equal(approved.status,200);assert.equal(approved.json().key,'second@gmail.com');
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual((await call(socket,'/api/owner/members',{headers:asOwner})).json().members.find(m=>m.key==='second@gmail.com').testflight,
    {status:'manual'},'without App Store Connect the owner adds the tester by hand');
  assert.equal((await google('second@gmail.com')).status,302);
  const added=(await call(socket,'/api/owner/members',{method:'POST',headers:asOwner,body:{provider:'google',email:'Third@Gmail.com'}})).json();
  assert.equal(added.key,'third@gmail.com');
  assert.equal((await call(socket,'/api/owner/members',{method:'POST',headers:asOwner,body:{provider:'google',email:'third@gmail.com'}})).status,409);
  assert.equal((await call(socket,'/api/owner/members',{method:'POST',headers:asOwner,body:{provider:'apple',email:'x@example.com'}})).status,400);
  const third=cookieOf(await google('third@gmail.com'));
  assert.equal((await call(socket,'/api/owner/members/'+added.id,{method:'PATCH',headers:asOwner,body:{link:friend}})).json().link,friend);
  assert.equal((await call(3420,'/api/session',{headers:third})).json().user.login,friend,'a first link keeps the session');
  assert.equal((await call(socket,'/api/owner/members/'+added.id,{method:'PATCH',headers:asOwner,body:{link:null}})).status,200);
  assert.equal((await call(3420,'/api/session',{headers:third})).status,401,'unlinking signs out');
  const dismissed=(await call(socket,'/api/owner/members',{headers:asOwner})).json().waiting;
  for(const w of dismissed)assert.equal((await call(socket,'/api/owner/waiting/'+w.id,{method:'DELETE',headers:asOwner})).status,200);
  assert.deepEqual((await call(socket,'/api/owner/members',{headers:asOwner})).json().waiting,[]);
  const revoke=(await call(socket,'/api/owner/invites',{method:'POST',headers:asOwner,body:{}})).json();
  assert.equal((await call(socket,'/api/owner/invites/'+revoke.id,{method:'DELETE',headers:asOwner})).status,200);
  assert.equal((await call(3420,'/invite/'+revoke.url.split('/').pop())).status,410);

  // Linking to the owner's login (full owner rights) only by a confirmed change to an existing member.
  assert.equal((await call(socket,'/api/owner/members',{headers:asOwner})).json().owner,owner);
  assert.equal((await call(socket,'/api/owner/invites',{method:'POST',headers:asOwner,body:{link:owner}})).status,400);
  assert.equal((await call(socket,'/api/owner/members',{method:'POST',headers:asOwner,body:{provider:'google',email:'fourth@gmail.com',link:owner}})).status,400);
  await google('waits@gmail.com');
  const waits=(await call(socket,'/api/owner/members',{headers:asOwner})).json().waiting.find(w=>w.email==='waits@gmail.com');
  assert.equal(waits.selfReported,undefined,'Google names are not self-reported');
  assert.equal((await call(socket,'/api/owner/waiting/'+waits.id+'/approve',{method:'POST',headers:asOwner,body:{link:owner}})).status,400);
  assert.equal((await call(socket,'/api/owner/members/'+added.id,{method:'PATCH',headers:asOwner,body:{link:owner}})).status,400);
  assert.equal((await call(socket,'/api/owner/members/'+added.id,{method:'PATCH',headers:asOwner,body:{link:owner,confirmOwner:'true'}})).json().link,owner);

  // A pinned Google account's email used by another Google account does not spend an invite; neither does a failed add.
  const pinned=(await call(socket,'/api/owner/invites',{method:'POST',headers:asOwner,body:{}})).json(),pinnedToken=pinned.url.split('/').pop();
  googleSub='someone-else';
  const changed=await google('member@gmail.com','invite='+pinnedToken);
  assert.equal(changed.status,403);assert.match(changed.body,/different Google account/);
  googleSub=null;
  assert.equal((await call(3420,'/invite/'+pinnedToken)).status,200,'the invite is still unused');
  const odd=await google('odd!name@gmail.com','invite='+pinnedToken);
  assert.equal(odd.status,400);assert.match(odd.body,/Sign-in didn&#39;t finish|Sign-in didn't finish/);
  assert.equal((await call(3420,'/invite/'+pinnedToken)).status,200,'a failed add leaves the invite unused');
  assert.equal((await google('member@gmail.com','invite='+pinnedToken)).status,302,'the pinned account itself may use it');

  // Apple names are self-reported: they never name a linked library, and the member directory hides Apple subjects.
  const before=(await call(socket,'/api/members',{headers:asOwner})).json().find(p=>p.login===friend).name;
  const linkedApple=(await call(socket,'/api/owner/invites',{method:'POST',headers:asOwner,body:{link:friend}})).json();
  assert.equal((await appleSignIn({sub:'002.linked'},{invite:linkedApple.url.split('/').pop(),name:'Mallory Friend'})).status,200);
  assert.equal((await call(socket,'/api/members',{headers:asOwner})).json().find(p=>p.login===friend).name,before);
  const ownApple=(await call(socket,'/api/owner/invites',{method:'POST',headers:asOwner,body:{}})).json();
  assert.equal((await appleSignIn({sub:'003.own'},{invite:ownApple.url.split('/').pop(),name:'Olive Apple'})).status,200);
  const directory=(await call(3420,'/api/members',{headers:cookieOf(await google('second@gmail.com'))})).body;
  assert.ok(!directory.includes('003.own')&&!directory.includes('002.linked'),'Apple subjects are not shared');
  const olive=JSON.parse(directory).find(p=>p.name==='Olive Apple');
  assert.match(olive.login,/^apple:[a-z0-9_-]{16}$/);
  const oliveMember=(await call(socket,'/api/owner/members',{headers:asOwner})).json().members.find(m=>m.name==='Olive Apple');
  assert.equal(oliveMember.selfReported,true);

  // Apple sign-in shares the Google callback's per-client limit.
  let status;
  for(let i=0;i<21;i++)status=(await appleSignIn({},{},{'cf-connecting-ip':'198.51.100.7'})).status;
  assert.equal(status,429);
});
