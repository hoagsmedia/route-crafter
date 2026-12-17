import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('every listener keeps idle connections longer than the proxies in front of it',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rc-capacity-b-http-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'tailscale',SOCKET_PATH:join(dir,'http.sock'),PROXY_PORT:'1',PROXY_SECRET:'s'.repeat(32),
    OWNER_LOGIN:'owner@example.test',TAILSCALE_ALLOWED_LOGINS:'owner@example.test',LIDAR_URLS:'',TRAILS_URL:''});
  // Nothing actually listens: the servers are only collected.
  const servers=[],listen=http.Server.prototype.listen;
  http.Server.prototype.listen=function(){servers.push(this);return this;};
  try{await import('../server.mjs');}finally{http.Server.prototype.listen=listen;}
  assert.equal(servers.length,2,'the Unix socket and the Caddy listener');
  for(const s of servers){assert.equal(s.keepAliveTimeout,65000);assert.equal(s.headersTimeout,66000);}
});
