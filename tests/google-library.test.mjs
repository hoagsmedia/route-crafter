import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import http from 'node:http';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// Exercise the production request listeners, OAuth callback and SQLite ownership together.
test('Google-only members own private libraries and appear in the shared member directory',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rc-google-library-')),socket=join(dir,'http.sock');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const email='walker@gmail.com',owner='owner@example.com',host='trails.example',proxySecret='p'.repeat(32);
  Object.assign(process.env,{AUTH_MODE:'tailscale',DATA_DIR:dir,SOCKET_PATH:socket,TAILSCALE_ALLOWED_LOGINS:owner,GOOGLE_ALLOWED_EMAILS:email+',linked@gmail.com',GOOGLE_LINKS:'linked@gmail.com='+owner,
    OWNER_LOGIN:owner,PUBLIC_ORIGIN:'https://private.example',PROXY_SECRET:proxySecret,PROXY_PORT:'3410',
    PUBLIC_PORT:'3420',PUBLIC_GOOGLE_ORIGIN:'https://'+host,SESSION_SECRET:'s'.repeat(32),GOOGLE_CLIENT_SECRET:'test',GOOGLE_CLIENT_ID:'client'});
  const listeners=new Map();
  t.mock.method(http.Server.prototype,'listen',function(port){listeners.set(port,this.listeners('request')[0]);return this;});
  let nonce,googleEmail=email;
  t.mock.method(globalThis,'fetch',async endpoint=>{
    assert.equal(endpoint,'https://oauth2.googleapis.com/token');
    const payload={sub:'pinned-subject',email:googleEmail.toUpperCase(),name:'Trail Walker',email_verified:true,aud:'client',iss:'https://accounts.google.com',nonce,exp:Date.now()/1000+100};
    return Response.json({id_token:'h.'+Buffer.from(JSON.stringify(payload)).toString('base64url')+'.s'});
  });
  await import('../server.mjs');
  async function call(port,url,{headers={},method='GET',body}={}){
    const req=Object.assign(Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]),{url,method,headers:{host,...headers},socket:{remoteAddress:port===socket?undefined:'127.0.0.1'}});
    const res=Object.assign(new EventEmitter(),{req,headers:{},setHeader(k,v){this.headers[k]=v;},writeHead(status,headers){this.status=status;Object.assign(this.headers,headers);},write(chunk){this.events=(this.events||'')+chunk;},end(bytes){this.writableEnded=true;this.body=bytes&&String(bytes);}});
    await listeners.get(port)(req,res);
    return res;
  }
  const html=await call(3420,'/?route=123');
  assert.equal(html.status,302);assert.equal(html.headers.Location,'/welcome?return=%2F%3Froute%3D123');
  assert.equal((await call(3420,'//other.example/path')).headers.Location,'/welcome?return=%2F');
  assert.equal((await call(3420,html.headers.Location)).status,200);
  assert.equal((await call(3420,'/welcome',{headers:{origin:'https://private.example'}})).status,403);
  const start=await call(3420,'/auth/google/start'),query=new URL(start.headers.Location).searchParams;
  nonce=query.get('nonce');
  const callback=await call(3420,'/auth/google/callback?code=test&state='+query.get('state'),{headers:{cookie:start.headers['Set-Cookie'].split(';')[0]}});
  assert.equal(callback.status,302);
  const headers={cookie:callback.headers['Set-Cookie'][1].split(';')[0]};
  assert.equal((await call(3420,html.headers.Location,{headers})).headers.Location,'/?route=123');
  const asOwner={'x-rc-proxy':proxySecret,'x-tailnet-login':owner};
  const session=JSON.parse((await call(3420,'/api/session',{headers:{...headers,...asOwner,'tailscale-user-login':owner}})).body);
  assert.equal(session.user.login,email);assert.equal(session.user.name,'Trail Walker');assert.equal(session.auth,'google');
  const denied=await call(3420,'/api/session',{headers:asOwner});
  assert.equal(denied.status,401);assert.equal(JSON.parse(denied.body).signIn,'/welcome');
  assert.equal((await call(3420,'/healthz',{headers:{host:'other.example'}})).status,421);
  assert.equal((await call(3420,'/api/shared')).status,401);
  assert.equal((await call(3420,'/api/routes',{headers:{...headers,'x-rc-account':owner}})).status,409);
  assert.equal((await call(3420,'/auth/logout',{headers:{origin:'https://private.example'},method:'POST'})).status,403);
  const route={name:'My ridge',points:[{lat:37.74,lng:-119.57},{lat:37.75,lng:-119.58}],checkpoints:[]};
  assert.equal((await call(3420,'/api/routes/ridge',{headers,method:'PUT',body:route})).status,200);
  assert.deepEqual(JSON.parse((await call(3410,'/api/routes',{headers:asOwner})).body),[]);
  assert.equal(JSON.parse((await call(3420,'/api/routes',{headers})).body)[0].name,'My ridge');
  assert.equal((await call(socket,'/api/routes',{headers:{'tailscale-user-login':email}})).status,401);
  assert.equal((await call(3410,'/api/routes',{headers:{...asOwner,'x-tailnet-login':email}})).status,401);
  const grant=await call(3420,'/api/grants',{headers,method:'POST',body:{grantee:owner,scope:{kind:'routes',id:'ridge'},level:'edit'}});
  assert.equal(grant.status,200,grant.body);
  const received=JSON.parse((await call(3410,'/api/shared-with-me',{headers:asOwner})).body);
  assert.equal(received[0].sharedBy,email);
  const verifier=randomBytes(32).toString('base64url'),challenge=createHash('sha256').update(verifier).digest('base64url');
  const app=await call(3420,'/auth/google/start?app=1&app_challenge='+challenge);
  const params=new URL(app.headers.Location).searchParams;
  nonce=params.get('nonce');
  const appCallback=await call(3420,'/auth/google/callback?code=test&state='+params.get('state'),{headers:{cookie:app.headers['Set-Cookie'].split(';')[0]}});
  const code=new URL(appCallback.headers.Location).searchParams.get('code');
  const token=await call(3420,'/auth/app/token',{method:'POST',body:{code,verifier}});
  assert.equal(token.status,200);
  const native={authorization:'Bearer '+JSON.parse(token.body).session};
  assert.equal((await call(3420,'/api/session',{headers:native})).status,200);
  nonce=query.get('nonce');
  const named=await call(socket,'/api/session',{headers:{'tailscale-user-login':owner,'tailscale-user-name':'Ridge Guide'}});
  assert.equal(JSON.parse(named.body).user.name,'Ridge Guide');
  googleEmail='linked@gmail.com';
  const linked=await call(3420,'/auth/google/callback?code=test&state='+query.get('state'),{headers:{cookie:start.headers['Set-Cookie'].split(';')[0]}});
  const alias={cookie:linked.headers['Set-Cookie'][1].split(';')[0],'x-rc-account':owner};
  const login=JSON.parse((await call(3420,'/api/session',{headers:alias})).body);
  assert.equal(login.user.email,googleEmail);assert.equal(login.user.login,owner);assert.equal(login.auth,'google');
  assert.equal(login.user.name,'Ridge Guide','a linked Google callback preserves the unchosen Tailscale name');
  const tail={'tailscale-user-login':owner,'x-rc-account':owner};
  assert.equal((await call(socket,'/api/routes/private',{headers:tail,method:'PUT',body:route})).status,200);
  assert.equal(JSON.parse((await call(3420,'/api/routes/private',{headers:alias})).body).name,route.name);
  assert.equal((await call(3420,'/api/routes/private',{headers})).status,404);
  assert.equal((await call(3420,'/api/routes',{headers:{...alias,'x-rc-account':googleEmail}})).status,409);
  assert.equal((await call(3420,'/auth/logout',{headers:alias,method:'POST'})).status,303);
  assert.equal((await call(3420,'/api/session',{headers:alias})).status,401);
  assert.equal((await call(3420,'/api/session',{headers:native})).status,200);
  googleEmail=owner;
  assert.equal((await call(3420,'/auth/google/callback?code=test&state='+query.get('state'),{headers:{cookie:start.headers['Set-Cookie'].split(';')[0]}})).status,403);
  for(const port of [3410,socket]){
    for(const path of ['/welcome','/auth/google/start','/auth/google/callback','/auth/open-share'])
      assert.equal((await call(port,path)).status,404,path);
    for(const path of ['/auth/app/token','/auth/logout'])assert.equal((await call(port,path,{method:'POST'})).status,404);
    assert.equal((await call(port,'/api/session',{headers})).status,401);
  }
  for(const path of ['/sw.js','/manifest.webmanifest','/icon.svg'])assert.equal((await call(3420,path)).status,200,path);
  for(const path of ['/app.js','/style.css','/dark.css','/reachability.js','/vendor/leaflet.js'])assert.equal((await call(3420,path)).status,401,path);
  assert.equal((await call(3420,'/share.html')).status,302);
  const stream=await call(3420,'/api/me/live?client=test_client',{headers});
  assert.match(stream.events,/event: hello/);
  assert.equal((await call(3420,'/auth/logout',{method:'POST',headers:native})).status,200);
  assert.equal((await call(3420,'/api/session',{headers})).status,401);
  assert.equal(stream.writableEnded,true);assert.match(stream.events,/event: gone/);
  const members=JSON.parse((await call(3410,'/api/members',{headers:asOwner})).body);
  assert.equal(members.find(person=>person.login===email).name,'Trail Walker');
});
