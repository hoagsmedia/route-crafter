import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {caddyIdentity} from '../lib/auth.mjs';

// The homelab Caddy path: a second loopback listener that trusts a verified login only with the shared secret.
const dir=mkdtempSync(join(tmpdir(),'rc-caddy-')),socket=join(dir,'http.sock'),port=34000+Math.floor(Math.random()*5000);
const SECRET='s'.repeat(40),OWNER='trailowner@github',FRIEND='sam@example.com',ORIGIN='https://trails.lab.example.com';
let child;
before(async()=>{
  child=spawn(process.execPath,['server.mjs'],{cwd:join(import.meta.dirname,'..'),env:{...process.env,AUTH_MODE:'tailscale',SOCKET_PATH:socket,DATA_DIR:dir,OWNER_LOGIN:OWNER,TAILSCALE_ALLOWED_LOGINS:`${OWNER},${FRIEND}`,PROXY_PORT:String(port),PROXY_HOST:'127.0.0.1',PROXY_SECRET:SECRET,PUBLIC_ORIGIN:`${ORIGIN},https://server.example.ts.net:8443`},stdio:['ignore','pipe','pipe']});
  let out='';await new Promise((resolve,reject)=>{child.stdout.on('data',d=>{out+=d;if(out.includes('Caddy listener')&&out.includes('Unix socket'))resolve();});child.on('exit',c=>reject(Error('Server exited '+c)));});
});
after(async()=>{child.kill();await once(child,'exit');rmSync(dir,{recursive:true,force:true});});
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

test('caddyIdentity unit checks',()=>{
  const allowed=new Set([OWNER]);
  assert.deepEqual(caddyIdentity({headers:{'x-rc-proxy':SECRET,'x-tailnet-login':OWNER}},SECRET,allowed),{login:OWNER,name:OWNER});
  assert.equal(caddyIdentity({headers:{'x-rc-proxy':SECRET,'x-tailnet-login':OWNER}},'short',allowed),null,'a weak configured secret disables the path');
  assert.equal(caddyIdentity({headers:{'x-rc-proxy':[SECRET],'x-tailnet-login':OWNER}},SECRET,allowed),null);
});
