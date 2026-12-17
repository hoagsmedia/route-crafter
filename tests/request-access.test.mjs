import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import http2 from 'node:http2';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import {createHash,generateKeyPairSync,randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {appleKeys,hashed} from './support/apple.mjs';

// Request access end to end on the production listeners, with APNs and App Store Connect mocked.
test('non-members request access, the owner is pushed once and approval sends a TestFlight invite',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rc-requests-')),socket=join(dir,'http.sock');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const key=()=>generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey.export({format:'pem',type:'pkcs8'});
  writeFileSync(join(dir,'apns.p8'),key());writeFileSync(join(dir,'asc.p8'),key());
  const owner='owner@example.com',friend='friend@example.com',host='trails.example',proxySecret='p'.repeat(32),origin='https://'+host;
  Object.assign(process.env,{AUTH_MODE:'tailscale',DATA_DIR:dir,SOCKET_PATH:socket,TAILSCALE_ALLOWED_LOGINS:owner+','+friend,
    GOOGLE_ALLOWED_EMAILS:'member@gmail.com',GOOGLE_LINKS:'',OWNER_LOGIN:owner,PUBLIC_ORIGIN:'https://private.example',
    PROXY_SECRET:proxySecret,PROXY_PORT:'3410',PUBLIC_PORT:'3420',PUBLIC_GOOGLE_ORIGIN:origin,SESSION_SECRET:'s'.repeat(32),
    GOOGLE_CLIENT_SECRET:'test',GOOGLE_CLIENT_ID:'client',
    APNS_KEY_PATH:join(dir,'apns.p8'),APNS_KEY_ID:'KEY1234567',APNS_TEAM_ID:'TEAM123456',APNS_TOPIC:'com.example.routecrafter',
    ASC_KEY_PATH:join(dir,'asc.p8'),ASC_KEY_ID:'ASC1234567',ASC_ISSUER_ID:'11111111-2222-3333-4444-555555555555',ASC_BETA_GROUP_ID:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'});
  const listeners=new Map();
  t.mock.method(http.Server.prototype,'listen',function(port){listeners.set(port,this.listeners('request')[0]);return this;});
  const pushes=[];
  t.mock.method(http2,'connect',()=>Object.assign(new EventEmitter(),{destroy(){},request(headers){
    const stream=new EventEmitter();
    stream.end=payload=>{pushes.push({path:headers[':path'],payload:JSON.parse(payload)});queueMicrotask(()=>{stream.emit('response',{':status':200});stream.emit('end');});};
    return stream;}}));
  const apple=appleKeys('apple-key'),asc=[];
  let nonce,googleEmail,ascReply=()=>new Response(null,{status:201});
  t.mock.method(globalThis,'fetch',async (endpoint,options)=>{
    if(endpoint==='https://appleid.apple.com/auth/keys')return Response.json(apple.jwks());
    if(endpoint.startsWith('https://api.appstoreconnect.apple.com/')){asc.push({endpoint,body:options.body&&JSON.parse(options.body)});return ascReply(endpoint);}
    const payload={sub:'sub-'+googleEmail,email:googleEmail,name:'Google <'+googleEmail.split('@')[0]+'>',email_verified:true,aud:'client',iss:'https://accounts.google.com',nonce,exp:Date.now()/1000+100};
    return Response.json({id_token:'h.'+Buffer.from(JSON.stringify(payload)).toString('base64url')+'.s'});
  });
  await import('../server.mjs');
  async function call(port,url,{headers={},method='GET',body,form}={}){
    const raw=form?new URLSearchParams(form).toString():body?JSON.stringify(body):'';
    const req=Object.assign(Readable.from(raw?[Buffer.from(raw)]:[]),{url,method,
      headers:{host,...(form?{'content-type':'application/x-www-form-urlencoded'}:body?{'content-type':'application/json'}:{}),...headers},
      socket:{remoteAddress:port===socket?undefined:'127.0.0.1'}});
    const res=Object.assign(new EventEmitter(),{req,headers:{},setHeader(k,v){this.headers[k]=v;},writeHead(status,headers){this.status=status;Object.assign(this.headers,headers);},write(){},end(bytes){this.body=bytes&&String(bytes);}});
    await listeners.get(port)(req,res);
    res.json=()=>JSON.parse(res.body);
    return res;
  }
  async function google(email,query=''){
    googleEmail=email;
    const start=await call(3420,'/auth/google/start?'+query),location=new URL(start.headers.Location);nonce=location.searchParams.get('nonce');
    return call(3420,'/auth/google/callback?code=c&state='+location.searchParams.get('state'),{headers:{cookie:start.headers['Set-Cookie'].split(';')[0]}});
  }
  const settle=()=>new Promise(resolve=>setTimeout(resolve,20));
  const asOwner={'tailscale-user-login':owner};
  const members=async()=>(await call(socket,'/api/owner/members',{headers:asOwner})).json();
  assert.equal((await call(socket,'/api/push-token',{method:'POST',headers:asOwner,body:{token:'ab'.repeat(32),env:'production'}})).status,200);

  // Web: the not-invited page offers the form and a 15-minute signed cookie for the verified account.
  const refused=await google('walker@gmail.com');
  assert.equal(refused.status,403);
  assert.ok(refused.body.includes('<form method="post" action="/auth/request">'));
  assert.ok(refused.body.includes('value="Google &lt;walker&gt;"'),'the prefilled name is escaped');
  const requestCookie=refused.headers['Set-Cookie'].find(c=>c.startsWith('__Host-rc_request='));
  assert.match(requestCookie,/HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=900$/);
  const cookie={cookie:requestCookie.split(';')[0]};
  const form={name:'Walker <b>',note:'Friend of Sam'};
  assert.equal((await call(3420,'/auth/request',{method:'POST',headers:cookie,form})).status,403,'Origin is required');
  assert.equal((await call(3420,'/auth/request',{method:'POST',headers:{...cookie,origin:'https://evil.example'},form})).status,403);
  const forged=await call(3420,'/auth/request',{method:'POST',headers:{cookie:cookie.cookie.replace(/.$/,c=>c==='0'?'1':'0'),origin},form});
  assert.equal(forged.status,400);
  const sent=await call(3420,'/auth/request',{method:'POST',headers:{...cookie,origin},form});
  assert.equal(sent.status,200);assert.match(sent.body,/Request sent\./);
  await settle();
  assert.equal(pushes.length,1);
  assert.equal(pushes[0].path,'/3/device/'+'ab'.repeat(32));
  assert.deepEqual(pushes[0].payload,{open:'members',aps:{alert:{title:'Route Crafter',body:'Walker <b> asked to join Route Crafter.'},sound:'default'}});
  assert.ok(!JSON.stringify(pushes).includes('Friend of Sam')&&!JSON.stringify(pushes).includes('walker@gmail.com'),'no note or email in the push');
  assert.equal((await call(3420,'/auth/request',{method:'POST',headers:{...cookie,origin},form:{name:'Walker',note:'Updated note'}})).status,200);
  await settle();
  assert.equal(pushes.length,1,'a second request within a day notifies nobody');
  let walker=(await members()).waiting.find(w=>w.email==='walker@gmail.com');
  assert.deepEqual([walker.name,walker.note,walker.selfReported],['Walker','Updated note',true]);assert.ok(walker.requestedAt);

  // iPhone: Apple's not-invited reply and the Google app flow's code both carry a request token.
  const raw='nonce-'+randomBytes(8).toString('hex');
  const denied=await call(3420,'/auth/apple/token',{method:'POST',body:{identityToken:apple.token({nonce:hashed(raw),email:'ada@privaterelay.appleid.com',email_verified:true}),nonce:raw,name:'Ada'}});
  assert.equal(denied.status,403);
  const appleRequest=await call(3420,'/auth/request',{method:'POST',body:{request:denied.json().request,name:'Ada Apple',note:'Hi'}});
  assert.deepEqual(appleRequest.json(),{outcome:'requested'});
  assert.equal((await call(3420,'/auth/request',{method:'POST',body:{request:'forged.'+'0'.repeat(64)}})).status,400);
  await settle();
  assert.equal(pushes.length,2);assert.equal(pushes[1].payload.aps.alert.body,'Ada Apple asked to join Route Crafter.');
  const verifier=randomBytes(32).toString('base64url'),challenge=createHash('sha256').update(verifier).digest('base64url');
  const plain=await google('phone@gmail.com','app=1&app_challenge='+challenge);
  assert.equal(plain.headers.Location,'routecrafter://signed-in?error=invitedOnly','older apps get the plain outcome');
  const app=await google('phone@gmail.com','app=1&requests=1&app_challenge='+challenge);
  const location=new URL(app.headers.Location);
  assert.equal(location.searchParams.get('error'),'invitedOnly');
  const exchange=await call(3420,'/auth/app/token',{method:'POST',body:{code:location.searchParams.get('code'),verifier}});
  assert.equal(exchange.status,403);assert.equal(exchange.json().outcome,'invitedOnly');
  assert.equal((await call(3420,'/auth/request',{method:'POST',body:{request:exchange.json().request}})).json().outcome,'requested');
  const memberToken=await google('member@gmail.com','app=1&requests=1&app_challenge='+challenge);
  assert.match(memberToken.headers.Location,/^routecrafter:\/\/signed-in\?code=/,'members sign in as before');

  // Only the owner sees requests; only the public listener takes them.
  for(const port of [socket,3410])
    assert.equal((await call(port,'/auth/request',{method:'POST',body:{request:denied.json().request}})).status,404);
  let list=await members();
  const ada=list.waiting.find(w=>w.provider==='apple');
  assert.deepEqual([ada.name,ada.email,ada.note,ada.selfReported],['Ada Apple','ada@privaterelay.appleid.com','Hi',true]);
  for(const [method,path] of [['POST','members/x/testflight'],['GET','members']])
    assert.equal((await call(socket,'/api/owner/'+path,{method,headers:{'tailscale-user-login':friend}})).status,403);

  // Approval: a member at once, then a TestFlight invite (success, already a tester, failure and retry).
  const approve=id=>call(socket,'/api/owner/waiting/'+id+'/approve',{method:'POST',headers:asOwner,body:{}});
  const status=async email=>{for(let i=0;i<50;i++){const m=(await members()).members.find(x=>x.email===email);if(m?.testflight)return m;await settle();}};
  assert.equal((await approve(walker.id)).status,200);
  assert.deepEqual((await status('walker@gmail.com')).testflight,{status:'invited'});
  assert.deepEqual(asc[0].body.data.attributes,{email:'walker@gmail.com',firstName:'Walker',lastName:''});
  assert.equal((await google('walker@gmail.com')).status,302,'approved accounts sign in');
  ascReply=url=>url.endsWith('/betaTesters')?Response.json({errors:[{code:'DUPLICATE'}]},{status:409})
    :url.includes('filter')?Response.json({data:[{id:'t1'}]}):new Response(null,{status:204});
  await approve(ada.id);
  assert.deepEqual((await status('ada@privaterelay.appleid.com')).testflight,{status:'invited'});
  ascReply=()=>Response.json({errors:[{code:'FORBIDDEN_ERROR'}]},{status:403});
  const phone=(await members()).waiting.find(w=>w.email==='phone@gmail.com');
  await approve(phone.id);
  const failed=await status('phone@gmail.com');
  assert.deepEqual(failed.testflight,{status:'failed',reason:'App Store Connect 403 FORBIDDEN_ERROR'});
  ascReply=()=>new Response(null,{status:201});
  const retried=await call(socket,'/api/owner/members/'+failed.id+'/testflight',{method:'POST',headers:asOwner});
  assert.deepEqual(retried.json().testflight,{status:'invited'});
  assert.ok(!asc.some(c=>JSON.stringify(c).includes('BEGIN')));

  // Declining: hidden, and a new request within 7 days records nothing and pushes nothing.
  const late=await google('late@gmail.com'),lateCookie={cookie:late.headers['Set-Cookie'].find(c=>c.startsWith('__Host-rc_request=')).split(';')[0],origin};
  await call(3420,'/auth/request',{method:'POST',headers:lateCookie,form:{name:'Late'}});
  await settle();
  const pushed=pushes.length;
  const lateEntry=(await members()).waiting.find(w=>w.email==='late@gmail.com');
  assert.equal((await call(socket,'/api/owner/waiting/'+lateEntry.id,{method:'DELETE',headers:asOwner})).status,200);
  const again=await call(3420,'/auth/request',{method:'POST',headers:lateCookie,form:{name:'Late',note:'Again'}});
  assert.match(again.body,/Request sent\./);
  await settle();
  assert.equal(pushes.length,pushed);
  assert.ok(!(await members()).waiting.some(w=>w.email==='late@gmail.com'));
  // A request token for someone who has since become a member just signs in.
  const walkerToken=(await call(3420,'/auth/request',{method:'POST',headers:{...cookie,origin},form:{}}));
  assert.equal(walkerToken.status,302);assert.equal(walkerToken.headers.Location,'/auth/google/start');
});
