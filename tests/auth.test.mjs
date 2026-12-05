import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {tailscaleIdentity,requestOriginAllowed} from '../lib/auth.mjs';
const dir=mkdtempSync(join(tmpdir(),'rc-auth-')),socket=join(dir,'http.sock');let child;
before(async()=>{child=spawn(process.execPath,['server.mjs'],{cwd:join(import.meta.dirname,'..'),env:{...process.env,AUTH_MODE:'tailscale',SOCKET_PATH:socket,DATA_DIR:dir,TAILSCALE_ALLOWED_LOGINS:'owner@example.com'},stdio:['ignore','pipe','pipe']});await Promise.race([once(child.stdout,'data'),once(child,'exit').then(([c])=>{throw Error('Server exited '+c);})]);});
after(async()=>{child.kill();await once(child,'exit');rmSync(dir,{recursive:true,force:true});});
function request(path,headers={}){return new Promise((resolve,reject)=>{http.get({socketPath:socket,path,headers},res=>{let body='';res.on('data',d=>body+=d);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(body)}));}).on('error',reject);});}
test('trusted Tailscale identity signs in without bearer tokens or cookies',async()=>{const response=await request('/api/session',{'Tailscale-User-Login':'owner@example.com','Tailscale-User-Name':'Trail Owner'});assert.equal(response.status,200);assert.equal(response.body.auth,'tailscale');assert.equal(response.body.user.login,'owner@example.com');assert.equal((await request('/api/routes',{'Tailscale-User-Login':'owner@example.com'})).status,200);});
test('missing identity, other tailnet accounts and old app tokens cannot sign in',async()=>{assert.equal((await request('/api/session')).status,401);assert.equal((await request('/api/session',{'Tailscale-User-Login':'other@example.com'})).status,401);assert.equal((await request('/api/session',{Authorization:'Bearer old-token'})).status,401);});
test('TCP clients cannot spoof Tailscale headers even with an allowed login',()=>{assert.equal(tailscaleIdentity({socket:{remoteAddress:'127.0.0.1'},headers:{'tailscale-user-login':'owner@example.com'}},new Set(['owner@example.com'])),null);assert.equal(tailscaleIdentity({socket:{remoteAddress:undefined},headers:{'tailscale-user-login':'owner@example.com, other@example.com'}},new Set(['owner@example.com'])),null);});

test('browser origins use the configured Serve address despite backend Host rewriting',()=>{
  const origin='https://server.example.ts.net:8443';
  const req={headers:{host:'localhost',origin}};
  assert.equal(requestOriginAllowed(req,origin),true);
  for(const bad of ['https://evil.example','https://server.example.ts.net','http://server.example.ts.net:8443','null','invalid',origin+'/path',origin+'/']){
    assert.equal(requestOriginAllowed({headers:{host:'localhost',origin:bad,'x-forwarded-host':'server.example.ts.net:8443'}},origin),false);
  }
  assert.equal(requestOriginAllowed({headers:{host:'localhost'}},origin),true);
  assert.equal(requestOriginAllowed({headers:{host:'localhost:3000',origin:'http://localhost:3000'}}),true);
  assert.equal(requestOriginAllowed({headers:{host:'localhost',origin,'x-forwarded-host':'server.example.ts.net:8443'}}),false);
});

test('several configured origins are each accepted exactly, and nothing else',()=>{
  const list='https://trails.example.ts.net, https://server.example.ts.net:8443';
  for(const ok of ['https://trails.example.ts.net','https://server.example.ts.net:8443'])assert.equal(requestOriginAllowed({headers:{host:'localhost',origin:ok}},list),true,ok);
  for(const bad of ['https://trails.example.ts.net:8443','https://server.example.ts.net','https://evil.example','https://trails.example.ts.net.evil.example'])assert.equal(requestOriginAllowed({headers:{host:'localhost',origin:bad}},list),false,bad);
});
