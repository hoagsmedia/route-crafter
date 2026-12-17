import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {GoogleAccounts} from '../lib/google-accounts.mjs';
import {createHash,createHmac,randomBytes} from 'node:crypto';
import {clientKey,googleConfig,googleRoutes,safeReturn,signSession,verifySession} from '../lib/google-auth.mjs';

const email='member@gmail.com',allowed=new Set([email]),secret='s'.repeat(32);
const config={clientId:'test-client',clientSecret:'test-secret',origin:'https://trails.example',secret};

test('Google listener configuration is optional and validates its trust boundary',t=>{
  const log=t.mock.method(console,'info',()=>{});
  const env={PUBLIC_PORT:'3420',PUBLIC_GOOGLE_ORIGIN:config.origin,SESSION_SECRET:secret,GOOGLE_CLIENT_ID:'client',GOOGLE_CLIENT_SECRET:'secret'};
  assert.equal(googleConfig(env,'tailscale').port,3420);
  assert.equal(googleConfig({PUBLIC_PORT:'3420'},'tailscale'),null);
  assert.match(log.mock.calls[0].arguments[0],/Google listener disabled/);
  assert.equal(googleConfig({},'development'),null);
  assert.throws(()=>googleConfig(env,'development'));
  for(const invalid of [{PUBLIC_PORT:'0'},{SESSION_SECRET:'short'},{PUBLIC_GOOGLE_ORIGIN:'http://example.org'},{PUBLIC_GOOGLE_ORIGIN:config.origin+'/auth'}])
    assert.throws(()=>googleConfig({...env,...invalid},'tailscale'));
});

test('session signature binds canonical email and expiry and requires current membership',()=>{
  const db=new DatabaseSync(':memory:'),accounts=new GoogleAccounts(db,allowed);
  const session=signSession(email.toUpperCase(),secret,0,500);
  assert.deepEqual(verifySession(session,secret,accounts,499),{login:email,name:email,via:'google',key:email,email});
  for(const value of [session.replace('500','501'),session.slice(0,-1),(session.endsWith('0')?session.slice(0,-1)+'1':session.slice(0,-1)+'0'),session+'.',session.replace('.0.','.1.')])
    assert.equal(verifySession(value,secret,accounts,499),null);
  assert.equal(verifySession(session,secret,accounts,500),null);
  const v1='v1.'+Buffer.from(email).toString('base64url')+'.500.'+createHmac('sha256',secret).update('v1|'+email+'|500').digest('hex');
  assert.equal(verifySession(v1,secret,accounts,499),null);
  new GoogleAccounts(db,new Set());
  assert.equal(verifySession(session,secret,accounts,499),null);
  new GoogleAccounts(db,allowed);
  assert.equal(verifySession(session,secret,accounts,499),null);
  db.close();
});

test('return paths stay on this origin after browser URL normalization',()=>{
  for(const path of [undefined,'//other','/\\other','/x/..//other','https://other','/\t/other'])assert.equal(safeReturn(path),'/');
  assert.equal(safeReturn('/?route=1#plan'),'/?route=1#plan');
});

function flow(allPerMinute=Infinity){
  let nonce,challenge,exchange,seen;
  const accounts=new GoogleAccounts(new DatabaseSync(':memory:'),allowed);
  const handler=googleRoutes(config,accounts,{seed:(...args)=>{seen=args;}},{allPerMinute,readBody:req=>req.body,fetchToken:async (url,options)=>{
    exchange=options;
    assert.equal(url,'https://oauth2.googleapis.com/token');
    assert.equal(options.body.get('redirect_uri'),config.origin+'/auth/google/callback');
    assert.equal(createHash('sha256').update(options.body.get('code_verifier')).digest('base64url'),challenge);
    const claims={sub:'subject',iss:'accounts.google.com',aud:config.clientId,email:email.toUpperCase(),name:'Walker',email_verified:true,
      nonce,exp:Date.now()/1000+60,...JSON.parse(options.body.get('code'))};
    return Response.json({id_token:'header.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.signature'});
  }});
  async function call(path,{cookie,ip,body,method='GET'}={}){
    const res={headers:{},setHeader(k,v){this.headers[k]=v;},writeHead(status,headers){this.status=status;Object.assign(this.headers,headers);},end(body){this.body=body;}};
    await handler({method,body,headers:{cookie,'cf-connecting-ip':ip}},res,new URL(path,config.origin));
    return res;
  }
  return {accounts,call,async start(query=''){
    const res=await call('/auth/google/start?'+query),url=new URL(res.headers.Location),params=url.searchParams;
    assert.equal(res.status,302);
    assert.equal(url.origin+url.pathname,'https://accounts.google.com/o/oauth2/v2/auth');
    for(const [k,v] of Object.entries({scope:'openid email profile',response_type:'code',prompt:'select_account',client_id:config.clientId,
      redirect_uri:config.origin+'/auth/google/callback',code_challenge_method:'S256'}))assert.equal(params.get(k),v);
    nonce=params.get('nonce');challenge=params.get('code_challenge');
    assert.ok(nonce&&challenge&&params.get('state'));
    assert.match(res.headers['Set-Cookie'],/HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=600/);
    assert.match(res.headers['Set-Cookie'],/^__Host-rc_oauth=/);assert.doesNotMatch(res.headers['Set-Cookie'],/domain=/i);
    return {state:params.get('state'),cookie:res.headers['Set-Cookie'].split(';')[0]};
  },callback:({state,cookie},claims={},ip)=>call('/auth/google/callback?'+new URLSearchParams({state,code:JSON.stringify(claims)}),{cookie,ip}),
  exchange:()=>exchange,seen:()=>seen};
}

function page(res,status,...copy){
  assert.equal(res.status,status);
  assert.equal(res.headers['Cache-Control'],'no-store');
  assert.equal(res.headers['Referrer-Policy'],'same-origin');
  assert.equal(res.headers['Content-Type'],'text/html; charset=utf-8');
  assert.equal(res.headers['Content-Security-Policy'],"default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; form-action 'self' https://accounts.google.com; frame-ancestors 'none'; base-uri 'none'");
  assert.doesNotMatch(res.body,/<script|https?:\/\//i);
  assert.match(res.body,/<img src="\/icon.svg"/);
  for(const text of copy)assert.ok(res.body.includes(text),text);
}

test('welcome and sign-out keep local returns, reject unsafe ones and recheck the session',async()=>{
  const f=flow(),cookie='__Host-rc_google='+signSession(email,secret,0);
  for(const path of ['/?route=1&tab=plan#ridge','//other.example','/a/..//other.example','https://other.example','/\\other.example']){
    const url='/welcome?return='+encodeURIComponent(path),dest=path.startsWith('/?')?path:'/';
    page(await f.call(url),200,'Route Crafter','Plan, record and share hikes.','Sign in with Google',
      'Invite only. Ask the person who runs this Route Crafter to add your Google account.',
      'href="/auth/google/start?return='+encodeURIComponent(dest)+'"');
    const signedIn=await f.call(url,{cookie});
    assert.equal(signedIn.status,302);assert.equal(signedIn.headers.Location,dest);
  }
  const logout=await f.call('/auth/logout',{method:'POST',cookie});
  assert.equal(logout.status,303);assert.equal(logout.headers.Location,'/welcome?signedOut=1');
  assert.match(logout.headers['Set-Cookie'],/^__Host-rc_google=;.*Max-Age=0/);
  page(await f.call(logout.headers.Location,{cookie}),200,'Signed out.','Sign in with Google');
});

test('open-share permits only the exact inline script and keeps the share private',async()=>{
  const res=await flow().call('/auth/open-share');
  assert.equal(res.status,200);
  assert.equal(res.headers['Cache-Control'],'no-store');
  assert.equal(res.headers['Referrer-Policy'],'same-origin');
  const scripts=[...res.body.matchAll(/<script>(.*?)<\/script>/gs)];
  assert.equal(scripts.length,1);
  const hash=createHash('sha256').update(scripts[0][1]).digest('base64');
  assert.equal(res.headers['Content-Security-Policy'],
    `default-src 'none'; script-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
});

test('cancelled and expired flows offer a retry without exchanging a code or exposing provider text',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=flow(),{state,cookie}=await f.start('return=%2Fshare.html');
  for(const error of ['access_denied','']){
    const res=await f.call('/auth/google/callback?error='+error+'&error_description=private&code=bad&state='+state,{cookie});
    page(res,400,"Sign-in didn't finish.",'Try again','/auth/google/start?return=%2Fshare.html');
    assert.doesNotMatch(res.body,/private|access_denied/);
  }
  t.mock.timers.tick(600000);
  page(await f.callback({state,cookie}),400,"Sign-in didn't finish.",'Try again');
  assert.equal(f.exchange(),undefined);
});

test('state and its signed cookie must match before exchanging the code',async()=>{
  const f=flow(),start=await f.start();
  for(const invalid of [{...start,state:'wrong'},{...start,cookie:start.cookie+'x'},{...start,cookie:''}]){
    const res=await f.callback(invalid);page(res,400,"Sign-in didn't finish.",'Try again');assert.match(res.headers['Set-Cookie'],/Max-Age=0/);
  }
  assert.equal(f.exchange(),undefined);
});

test('callback rejects invalid claims and HTML-escapes uninvited email',async()=>{
  for(const claims of [{iss:'other'},{aud:'other'},{exp:0},{nonce:'other'},{email_verified:false},{email_verified:'true'},{sub:null},{sub:''}]){
    const f=flow();assert.equal((await f.callback(await f.start(),claims)).status,400);assert.equal(f.seen(),undefined);
  }
  const f=flow(),res=await f.callback(await f.start(),{email:`<other>"'&@example.com`});
  page(res,403,"This Google account isn't invited",'&lt;other&gt;&quot;&#39;&amp;@example.com',
    'Ask the person who runs this Route Crafter to add it.','Use another account');
  assert.doesNotMatch(res.body,/<other>/);assert.equal(f.seen(),undefined);
});

test('web callback saves the Google name and issues only host-prefixed cookies',async()=>{
  const f=flow(),res=await f.callback(await f.start('return=%2F%3Froute%3D1'));
  assert.equal(res.status,302);assert.equal(res.headers.Location,'/?route=1');assert.deepEqual(f.seen(),[email,'Walker']);
  assert.equal(f.exchange().redirect,'error');assert.ok(f.exchange().signal);
  const [cleared,cookie]=res.headers['Set-Cookie'];
  assert.match(cleared,/^__Host-rc_oauth=;.*Max-Age=0/);
  assert.match(cookie,/^__Host-rc_google=(.+); HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=2592000$/);
  assert.equal(verifySession(cookie.split(';')[0].split('=')[1],secret,f.accounts).login,email);
});

test('lost and mismatched app flows return only a fixed failure without exchanging a code',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=flow(),app=await f.start('app=1&app_challenge='+randomBytes(32).toString('base64url'));
  const web=await f.start();
  assert.match(app.state,/^a\.[A-Za-z0-9_-]{43}$/);
  page(await f.callback({...web,state:'a.'+web.state}),400,"Sign-in didn't finish.");
  async function failsInApp(invalid){
    const res=await f.callback(invalid);
    assert.equal(res.status,302);
    assert.equal(res.headers.Location,'routecrafter://signed-in?error=failed');
    assert.match(res.headers['Set-Cookie'],/^__Host-rc_oauth=;.*Max-Age=0/);
  }
  await failsInApp({state:app.state});
  await failsInApp({...app,cookie:app.cookie+'x'});
  await failsInApp({...app,state:web.state});
  await failsInApp({...app,state:'a.'+web.state});
  await failsInApp({state:'a.forged'});
  t.mock.timers.tick(600000);
  await failsInApp(app);
  assert.equal(f.exchange(),undefined);
  assert.equal(f.seen(),undefined);
});

test('verified app callbacks return specific native errors',async()=>{
  const f=flow(),query='app=1&app_challenge='+randomBytes(32).toString('base64url');
  const start=await f.start(query);
  for(const [claims,outcome] of [[{email:'private@example.com'},'invitedOnly'],[{nonce:'wrong'},'failed']]){
    const res=await f.callback(start,claims);
    assert.equal(res.headers.Location,'routecrafter://signed-in?error='+outcome);
    assert.doesNotMatch(res.headers['Set-Cookie'],/rc_google/);
  }
  for(const [error,outcome] of [['access_denied','cancelled'],['server_error','failed']]){
    const res=await f.call('/auth/google/callback?state='+start.state+'&error='+error,{cookie:start.cookie});
    assert.equal(res.headers.Location,'routecrafter://signed-in?error='+outcome);
  }
  const limited=flow(0);
  assert.equal((await limited.callback(await limited.start(query))).headers.Location,'routecrafter://signed-in?error=limited');
});

async function appCode(f,ip){
  const verifier=randomBytes(32).toString('base64url');
  const challenge=createHash('sha256').update(verifier).digest('base64url');
  const res=await f.callback(await f.start('app=1&app_challenge='+challenge),{},ip);
  assert.equal(res.status,302);assert.doesNotMatch(res.headers['Set-Cookie'],/rc_google/);
  assert.match(res.headers.Location,/^routecrafter:\/\/signed-in\?code=[a-zA-Z0-9_-]{43}$/);
  return {code:new URL(res.headers.Location).searchParams.get('code'),verifier};
}
const redeem=(f,body,ip)=>f.call('/auth/app/token',{method:'POST',body,ip});

test('app start requires a SHA-256 challenge and exchange consumes the code on the first attempt',async()=>{
  const f=flow();
  for(const challenge of ['', 'short', 'A'.repeat(42)+'='])
    assert.equal((await f.call('/auth/google/start?app=1&app_challenge='+challenge)).status,400);
  const good=await appCode(f);
  const results=await Promise.all([redeem(f,good),redeem(f,good)]);
  assert.deepEqual(results.map(res=>res.status).sort(),[200,400]);
  assert.equal(verifySession(JSON.parse(results.find(res=>res.status===200).body).session,secret,f.accounts).login,email);
  const wrong=await appCode(f);
  assert.equal((await redeem(f,{...wrong,verifier:good.verifier})).status,400);
  assert.equal((await redeem(f,wrong)).status,400);
});

test('app codes expire after 60 seconds and cannot outlive sign-out',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=flow(),expired=await appCode(f);
  t.mock.timers.tick(60000);
  assert.equal((await redeem(f,expired)).status,400);
  const revoked=await appCode(f);
  f.accounts.revoke(email);
  assert.equal((await redeem(f,revoked)).status,400);
});

test('app codes evict the oldest outstanding code at capacity',async()=>{
  const f=flow(),first=await appCode(f);
  let last;
  for(let i=0;i<1000;i++)last=await appCode(f,String(Math.floor(i/20)));
  assert.equal((await redeem(f,first)).status,400);
  assert.equal((await redeem(f,last)).status,200);
});

test('only validated callbacks and known codes spend the per-client minute allowance',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=flow(),ip='192.0.2.1';
  for(let i=0;i<65;i++){
    const start=await f.start();
    assert.equal((await f.callback({...start,state:'wrong'},{},ip)).status,400);
    assert.equal((await redeem(f,{code:'unknown'},ip)).status,400);
  }
  const blocked=await appCode(f,ip),other=await appCode(f,ip),start=await f.start();
  for(let i=2;i<20;i++)assert.equal((await f.callback(start,{},ip)).status,302);
  const limited=await f.callback(start,{},ip);
  page(limited,429,'Too many sign-in attempts. Try again in a minute.','<a href="/welcome">Back</a>');
  assert.doesNotMatch(limited.body,/\/auth\/google\/start/);
  assert.equal((await redeem(f,blocked,ip)).status,429);
  assert.equal((await redeem(f,other,'192.0.2.2')).status,200);
  for(let i=0;i<20;i++)assert.equal((await f.callback(start)).status,302);
  assert.equal((await f.callback(start)).status,429);
  t.mock.timers.tick(60000);
  assert.equal((await f.callback(start,{},ip)).status,302);
  assert.equal((await f.callback(start)).status,302);
});

test('a different Google subject for an invited email receives a 403 page',async()=>{
  const f=flow(),start=await f.start();
  assert.equal((await f.callback(start)).status,302);
  const swapped=await f.callback(start,{sub:'other',name:'Impostor'});
  page(swapped,403,'This email was invited with a different Google account.','Use another account');
  assert.deepEqual(f.seen(),[email,'Walker']);assert.equal((await f.callback(start)).status,302);
});

test('the per-client limiter evicts the oldest key when 10,000 windows are active',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=flow(),start=await f.start();
  const callback=key=>f.callback(start,{},key);
  for(let i=0;i<20;i++)assert.equal((await callback('192.0.2.1')).status,302);
  for(let i=1;i<10000;i++)assert.equal((await callback('2001:db8:'+i.toString(16)+'::1')).status,302);
  assert.equal((await callback('192.0.2.1')).status,429);
  assert.equal((await callback('192.0.2.2')).status,302);
  assert.equal((await callback('192.0.2.1')).status,302);
});

test('every client together is capped per minute',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=flow(300),start=await f.start();
  for(let i=0;i<300;i++)assert.equal((await f.callback(start,{},'198.51.100.'+(i%250)+'')).status!==429,true);
  assert.equal((await f.callback(start,{},'203.0.113.77')).status,429);
});

test('sign-in rate limits key IPv6 clients by their /64 and IPv4 by address',()=>{
  assert.equal(clientKey('2001:db8:1:2:aaaa::1'),clientKey('2001:0db8:0001:0002:ffff:1:2:3'));
  assert.notEqual(clientKey('2001:db8:1:2::1'),clientKey('2001:db8:1:3::1'));
  assert.equal(clientKey('2001:db8::5'),'2001:db8:0:0::/64');
  assert.equal(clientKey('203.0.113.9'),'203.0.113.9');
  assert.equal(clientKey(undefined),'shared');
});
