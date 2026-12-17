import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {startServer,stopServer} from './support/server.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {signSession} from '../lib/google-auth.mjs';

// The homelab Caddy path: a second loopback listener that trusts a verified login only with the shared secret.
const dir=mkdtempSync(join(tmpdir(),'rc-caddy-')),socket=join(dir,'http.sock'),port=34000+Math.floor(Math.random()*5000);
const SECRET='s'.repeat(40),OWNER='trailowner@github',FRIEND='sam@example.com',ORIGIN='https://trails.example.com';
let child;
before(async()=>{
  child=await startServer({AUTH_MODE:'tailscale',SOCKET_PATH:socket,DATA_DIR:dir,OWNER_LOGIN:OWNER,
    TAILSCALE_ALLOWED_LOGINS:`${OWNER},${FRIEND}`,
    GOOGLE_ALLOWED_EMAILS:FRIEND+',alias@gmail.com,other@gmail.com',GOOGLE_LINKS:'alias@gmail.com='+OWNER+',other@gmail.com='+OWNER,PUBLIC_PORT:String(port+6000),GOOGLE_CLIENT_ID:'client',GOOGLE_CLIENT_SECRET:'secret',SESSION_SECRET:SECRET,PUBLIC_GOOGLE_ORIGIN:'https://public.example',
    PROXY_PORT:String(port),PROXY_HOST:'127.0.0.1',PROXY_SECRET:SECRET,PUBLIC_ORIGIN:`${ORIGIN},https://server.example.ts.net:8443`});
});
after(async()=>{await stopServer(child);rmSync(dir,{recursive:true,force:true});});
const viaCaddy=(path,headers={},{method='GET',body}={})=>new Promise((resolve,reject)=>{const req=http.request({host:'127.0.0.1',port,path,method,headers:{...(body?{'Content-Type':'application/json'}:{}),...headers}},res=>{let t='';res.on('data',d=>t+=d);res.on('end',()=>resolve({status:res.statusCode,body:t?JSON.parse(t):null}));});req.on('error',reject);if(body)req.write(JSON.stringify(body));req.end();});
const as=login=>({'X-Rc-Proxy':SECRET,'X-Tailnet-Login':login});

test('Caddy-verified logins work only with the shared secret, and only for invited people',async()=>{
  const ok=await viaCaddy('/api/session',as('Sam@Example.com'));assert.equal(ok.status,200);assert.equal(ok.body.user.login,FRIEND);assert.equal(ok.body.origin,ORIGIN);
  assert.equal((await viaCaddy('/api/session',{'X-Tailnet-Login':OWNER})).status,401,'no secret');
  assert.equal((await viaCaddy('/api/session',{'X-Rc-Proxy':'s'.repeat(39)+'x','X-Tailnet-Login':OWNER})).status,401,'wrong secret');
  assert.equal((await viaCaddy('/api/session',as('stranger@example.com'))).status,401,'not invited');
  assert.equal((await viaCaddy('/api/session',{'X-Rc-Proxy':SECRET,'Tailscale-User-Login':OWNER})).status,401,'Tailscale headers are never trusted on this listener');
});

test('browser writes from the lab address are accepted; other origins are refused',async()=>{
  const route={name:'Lab ridge',points:[{lat:37.74,lng:-119.57},{lat:37.75,lng:-119.58}],checkpoints:[]};
  assert.equal((await viaCaddy('/api/routes/lab-1',{...as(OWNER),Origin:ORIGIN},{method:'PUT',body:route})).status,200);
  assert.equal((await viaCaddy('/api/routes/lab-2',{...as(OWNER),Origin:'https://evil.example'},{method:'PUT',body:route})).status,403);
  // Same private libraries as on the Tailscale address.
  assert.deepEqual((await viaCaddy('/api/routes',as(FRIEND))).body,[]);
  assert.deepEqual((await viaCaddy('/api/routes',as(OWNER))).body.map(r=>r.name),['Lab ridge']);
});

test('public listener accepts only its host, origin and signed member session',async()=>{
  const host='public.example',cookie='__Host-rc_google='+signSession(FRIEND,SECRET,0);
  const get=(path,headers={},method='GET',listener={port:port+6000})=>new Promise((resolve,reject)=>{
    http.get({host:'127.0.0.1',...listener,path,method,headers:{host,...headers}},res=>{
      let body='';res.on('data',d=>body+=d);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body}));
    }).on('error',reject);
  });
  assert.equal((await get('/healthz',{host:'other.example'})).status,421);
  const spoofed={...as(OWNER),'tailscale-user-login':OWNER};
  for(const path of ['/api/session','/api/routes','/api/shared']){
    const res=await get(path,spoofed);assert.equal(res.status,401);assert.deepEqual(JSON.parse(res.body),{error:'Sign in with Google.',signIn:'/welcome'});
  }
  assert.equal((await get('/api/session',{cookie:'__Host-rc_google='+signSession('removed@example.com',SECRET,0)})).status,401);
  for(const headers of [{cookie},{authorization:'Bearer '+signSession(FRIEND,SECRET,0)}]){
    const res=await get('/api/session',{...spoofed,...headers,origin:'https://'+host});
    const session=JSON.parse(res.body);assert.equal(session.user.login,FRIEND);assert.equal(session.auth,'google');
    assert.equal(session.signOut,'/auth/logout');assert.equal(session.origin,'https://'+host);
  }
  assert.equal((await get('/api/routes',{cookie,'x-rc-account':OWNER})).status,409);
  assert.equal((await get('/api/members',{cookie})).status,200);
  assert.equal((await get('/api/session',{cookie,origin:ORIGIN})).status,403);
  assert.equal((await viaCaddy('/api/session',{...as(OWNER),origin:'https://'+host})).status,403);
  const html=await get('/?route=123');assert.equal(html.status,302);assert.equal(html.headers.location,'/welcome?return=%2F%3Froute%3D123');
  assert.equal((await get('//other.example/path')).headers.location,'/welcome?return=%2F');
  assert.equal((await get('/welcome',{host:'other.example'})).status,421);
  // The privacy policy is readable without signing in, and gives away nothing private.
  const privacy=await get('/privacy');assert.equal(privacy.status,200);assert.match(privacy.body,/Route Crafter privacy/);
  assert.match(privacy.headers['content-security-policy'],/default-src 'none'/);assert.doesNotMatch(privacy.body,/<script/i);
  assert.equal((await get('/welcome',{origin:ORIGIN})).status,403);
  const welcome=await get(html.headers.location,spoofed);
  assert.equal(welcome.status,200);assert.match(welcome.body,/Sign in with Google/);
  assert.equal((await get(html.headers.location,{cookie})).headers.location,'/?route=123');
  for(const path of ['/app.js','/style.css','/dark.css','/share.js','/reachability.js','/zones/tz.js','/vendor/leaflet.js','/missing.txt','/healthz'])
    assert.equal((await get(path)).status,401,path);
  for(const path of ['/sw.js','/manifest.webmanifest','/icon.svg'])
    assert.equal((await get(path)).status,200,path);
  assert.equal((await get('/share.html')).status,302);
  assert.equal((await get('/app.js',{cookie})).status,200);
  assert.equal((await get('/api/session',{cookie:cookie.replace('__Host-','')})).status,401);
  assert.equal((await get('/auth/logout',{cookie,origin:ORIGIN},'POST')).status,403);
  const signedOut=await get('/auth/logout',{cookie},'POST');
  assert.equal(signedOut.status,303);assert.equal(signedOut.headers.location,'/welcome?signedOut=1');
  assert.match((await get(signedOut.headers.location,{cookie})).body,/Signed out\./);
  assert.match(signedOut.headers['set-cookie'][0],/^__Host-rc_google=;.*Max-Age=0/);
  assert.equal((await get('/api/session',{authorization:'Bearer '+signSession(FRIEND,SECRET,0)})).status,401);
  const renewed=signSession(FRIEND,SECRET,1);
  assert.equal((await get('/auth/logout',{authorization:'Bearer '+renewed},'POST')).status,200);
  assert.equal((await get('/api/session',{cookie:'__Host-rc_google='+renewed})).status,401);
  for(const listener of [{port},{socketPath:socket}]){
    for(const path of ['/welcome','/auth/google/start','/auth/google/callback','/auth/app/token','/auth/logout','/auth/open-share'])
      assert.equal((await get(path,{},'GET',listener)).status,404,path);
    assert.equal((await get('/api/session',{cookie},'GET',listener)).status,401);
  }
});

test('a linked public session opens the Unix socket library and keeps the sync guard',async()=>{
  const alias='alias@gmail.com';
  const call=(listener,path,headers,body,method=body?'PUT':'GET')=>new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',...listener,path,method,headers:{host:'public.example',...headers}},res=>{
      let text='';res.on('data',d=>text+=d);res.on('end',()=>resolve({status:res.statusCode,body:res.headers['content-type']?.includes('json')?JSON.parse(text):text}));
    });
    req.on('error',reject);req.end(body&&JSON.stringify(body));
  });
  const tail={socketPath:socket},pub={port:port+6000};
  const privateHeaders={'tailscale-user-login':OWNER.toUpperCase(),'x-rc-account':OWNER};
  const google={authorization:'Bearer '+signSession(alias,SECRET,0),'x-rc-account':OWNER};
  const route={name:'Same ridge',points:[{lat:37,lng:-119},{lat:38,lng:-119}],checkpoints:[]};
  assert.equal((await call(tail,'/api/routes/linked',privateHeaders,route)).status,200);
  for(const [listener,headers,auth] of [[tail,privateHeaders,'tailscale'],[pub,google,'google']]){
    const {body}=await call(listener,'/api/session',headers);
    assert.equal(body.auth,auth);assert.equal(body.user.login,OWNER);
    assert.equal(body.user.email,auth==='google'?alias:undefined);
    assert.equal((await call(listener,'/api/routes/linked',headers)).body.name,route.name);
    assert.equal((await call(listener,'/api/routes',{...headers,'x-rc-account':alias})).status,409);
  }
  assert.deepEqual((await call(pub,'/api/members',google)).body.map(m=>m.login),[FRIEND]);
  assert.equal((await call(pub,'/auth/logout',google,null,'POST')).status,200);
  assert.equal((await call(pub,'/api/session',google)).status,401);
  assert.equal((await call(pub,'/api/session',{authorization:'Bearer '+signSession('other@gmail.com',SECRET,0)})).status,200);
});
