import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {googlePage,invitePage} from './google-pages.mjs';
import {isInviteToken,subjectOf} from './members.mjs';

const sessionSeconds=30*24*60*60,flowSeconds=600;
const mac=(secret,message)=>createHmac('sha256',secret).update(message).digest('hex');
const sessionCookie='__Host-rc_google',flowCookie='__Host-rc_oauth',requestCookie='__Host-rc_request';
const requestSeconds=900;
const appStatePrefix='a.';
const openShareScript=`
  if(/^#[a-f0-9]{64}$/.test(location.hash))sessionStorage.setItem('rc-pending-share',location.hash);
  location.replace('/share.html');
`;
const openShareHash=createHash('sha256').update(openShareScript).digest('base64');
const digest=value=>createHash('sha256').update(value).digest('base64url');
// A 32-byte key has exactly 43 unpadded base64url characters.
const isKey=value=>typeof value==='string'&&value.length===43&&Buffer.from(value,'base64url').toString('base64url')===value;
const random=()=>randomBytes(32).toString('base64url');
const encode=value=>Buffer.from(value).toString('base64url');
function equal(a,b){
  if(typeof a!=='string'||typeof b!=='string')return false;
  const left=Buffer.from(a),right=Buffer.from(b);
  return left.length===right.length&&timingSafeEqual(left,right);
}
function cookieValue(req,name){
  return (req.headers.cookie||'').split(';').map(c=>c.trim()).find(c=>c.startsWith(name+'='))?.slice(name.length+1);
}
const cookie=(name,value,age)=>`${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${age}`;
function redirect(res,location){
  res.writeHead(302,{Location:location,'Cache-Control':'no-store'});
  res.end();
}

export function googleConfig(env,authMode){
  if(!env.PUBLIC_PORT)return null;
  const port=Number(env.PUBLIC_PORT);
  if(authMode!=='tailscale'||!Number.isInteger(port)||port<1||port>65535)throw Error('PUBLIC_PORT requires a valid port and Tailscale mode.');
  const {GOOGLE_CLIENT_ID:clientId,GOOGLE_CLIENT_SECRET:clientSecret,SESSION_SECRET:secret,PUBLIC_GOOGLE_ORIGIN:origin}=env;
  if(!clientId||!clientSecret||!origin){
    console.info('Route Crafter: Google listener disabled (missing Google configuration).');
    return null;
  }
  if(!secret||secret.length<32)throw Error('Google sign-in requires SESSION_SECRET of at least 32 characters.');
  const url=new URL(origin);
  if(url.protocol!=='https:'||url.origin!==origin)throw Error('PUBLIC_GOOGLE_ORIGIN must be an exact HTTPS origin.');
  return {port,origin,host:url.host,clientId,clientSecret,secret};
}

// The subject is a Google email (lowercase) or apple:<sub> (lib/members.mjs subjectOf).
export function signSession(subject,secret,epoch,expiry=Date.now()+sessionSeconds*1000){
  const payload=`v2.${encode(subject.startsWith('apple:')?subject:subject.toLowerCase())}.${expiry}.${epoch}`;
  return payload+'.'+mac(secret,payload);
}
export function verifySession(value,secret,accounts,now=Date.now()){
  const parts=typeof value==='string'&&/^v2\.([A-Za-z0-9_-]+)\.(\d{1,16})\.(\d{1,16})\.([a-f0-9]{64})$/.exec(value);
  if(!parts)return null;
  const [,encoded,expiry,epoch,signature]=parts,subject=Buffer.from(encoded,'base64url').toString();
  if(encode(subject)!==encoded||Number(expiry)<=now||!equal(signature,mac(secret,`v2.${encoded}.${expiry}.${epoch}`)))return null;
  const member=accounts.member(subject);
  if(member?.epoch!==Number(epoch))return null;
  return {login:member.login,name:member.login,via:member.provider,key:subject,...(member.provider==='google'?{email:subject}:member.email?{email:member.email}:{})};
}
export function googleIdentity(req,secret,accounts){
  // Scoped share bearers travel alongside the browser's Google cookie.
  const bearer=typeof req.headers.authorization==='string'&&req.headers.authorization.match(/^Bearer (v\d+\.[^ ]+)$/i);
  return verifySession(bearer?bearer[1]:cookieValue(req,sessionCookie),secret,accounts);
}

// Apple sends the name only on the first authorization: a string, or {givenName, familyName}.
function appleName(value){
  const text=typeof value==='string'?value:value&&typeof value==='object'?[value.givenName,value.familyName].filter(v=>typeof v==='string').join(' '):'';
  return text.replace(/\s+/g,' ').trim().slice(0,60)||undefined;
}

// A request to join carries the identity the provider just verified (provider, key, email, provider name), signed
// and valid for 15 minutes: the person can only ask for themselves.
export function signRequest(secret,{provider,key,email,name},expiry=Date.now()+requestSeconds*1000){
  const payload=encode(JSON.stringify({p:provider,k:key,e:email||null,n:name||null,x:expiry}));
  return payload+'.'+mac(secret,'request|'+payload);
}
export function verifyRequest(value,secret,now=Date.now()){
  const [payload,signature,extra]=typeof value==='string'&&value.length<=2048?value.split('.'):[];
  if(!payload||extra!==undefined||!equal(signature,mac(secret,'request|'+payload)))return null;
  let t;try{t=JSON.parse(Buffer.from(payload,'base64url').toString());}catch{return null;}
  if(!['google','apple'].includes(t?.p)||typeof t.k!=='string'||!t.k||!Number.isFinite(t.x)||t.x<=now)return null;
  return {provider:t.p,key:t.k,email:t.e||undefined,name:t.n||undefined};
}
async function readForm(req,max=4096){
  let text='';
  for await(const chunk of req){text+=chunk;if(text.length>max)throw Object.assign(Error('Request too large.'),{status:413});}
  return Object.fromEntries(new URLSearchParams(text));
}

export function safeReturn(path){
  if(!path?.startsWith('/')||path.startsWith('//')||/[\\\x00-\x1f\x7f]/.test(path))return '/';
  const url=new URL(path,'https://return.invalid');
  return url.pathname.startsWith('//')?'/':url.pathname+url.search+url.hash;
}

// Both stores insert in expiry order. Drop expired entries first, then the oldest at capacity.
function makeRoom(store,limit,now){
  for(const [key,entry] of store){
    if(entry.expiry>now)break;
    store.delete(key);
  }
  if(store.size>=limit)store.delete(store.keys().next().value);
}

// Cloudflare's CF-Connecting-IP (only cloudflared reaches this listener). IPv6 is keyed by its first 64 bits.
export function clientKey(ip){
  if(typeof ip!=='string'||!ip)return 'shared';
  if(!ip.includes(':'))return ip;
  const [head,tail='']=ip.toLowerCase().split('::'),left=head?head.split(':'):[],right=tail?tail.split(':'):[];
  const groups=ip.includes('::')?[...left,...Array(Math.max(0,8-left.length-right.length)).fill('0'),...right]:left;
  return groups.slice(0,4).map(g=>g.replace(/^0+(?=.)/,'')).join(':')+'::/64';
}

export function googleRoutes(config,accounts,people,{readBody,fetchToken=fetch,verifyApple,onRevoke,onJoin,onRequest,allPerMinute=300}){
  const {clientId,clientSecret,secret,origin}=config,callback=origin+'/auth/google/callback';
  const codes=new Map(),clients=new Map(),all={expiry:0,count:0};
  // The new member, null for an unusable invite, or false when the account cannot be added (shown as a failed sign-in).
  const join=(invite,account)=>{
    let member;
    try{member=accounts.acceptInvite(invite,account);}catch{return false;}
    if(member)onJoin?.();
    return member;
  };
  // Per client (an IPv6 client by its /64, which one user can rotate through), plus a cap for everyone together.
  function rateLimited(req,now){
    if(all.expiry<=now){all.expiry=now+60000;all.count=0;}
    if(++all.count>allPerMinute)return true;
    const key=clientKey(req.headers['cf-connecting-ip']);
    let window=clients.get(key);
    if(!window||window.expiry<=now){
      clients.delete(key);
      makeRoom(clients,10000,now);
      window={expiry:now+60000,count:0};
      clients.set(key,window);
    }
    return ++window.count>20;
  }
  return async function(req,res,url){
    res.setHeader('Cache-Control','no-store');
    // same-origin, not no-referrer: with no-referrer, Safari and Chrome send `Origin: null` on the Request access form
    // POST and the origin check refuses it. same-origin still sends nothing to Google or any other site.
    res.setHeader('Referrer-Policy','same-origin');
    const finish=(status,message)=>{res.writeHead(status);res.end(message);};
    if(url.pathname==='/welcome'&&['GET','HEAD'].includes(req.method)){
      const path=safeReturn(url.searchParams.get('return'));
      if(googleIdentity(req,secret,accounts))return redirect(res,path);
      return googlePage(res,url.searchParams.get('signedOut')==='1'?'signedOut':'welcome',path);
    }
    // A scoped share is a fragment secret. Keep it in this tab across the round trip to Google.
    if(url.pathname==='/auth/open-share'&&req.method==='GET'){
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8',
        'Content-Security-Policy':`default-src 'none'; script-src 'sha256-${openShareHash}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`});
      return res.end(`<!doctype html><title>Open shared adventure</title><script>${openShareScript}</script>`);
    }
    if(url.pathname==='/auth/logout'&&req.method==='POST'){
      const user=googleIdentity(req,secret,accounts);
      if(user){accounts.revoke(user.key);onRevoke?.();}
      res.setHeader('Set-Cookie',cookie(sessionCookie,'',0));
      if(req.headers.authorization)return finish(200,'Signed out.');
      res.writeHead(303,{Location:'/welcome?signedOut=1'});
      return res.end();
    }
    if(url.pathname==='/auth/app/token'&&req.method==='POST'){
      const request=await readBody(req,1024);
      const now=Date.now();
      // Checked before the code is used, so a limited client keeps a valid code for its retry.
      if(codes.has(request?.code)&&rateLimited(req,now))return finish(429,'Too many sign-in attempts. Try again in a minute.');
      const code=request?.code,entry=codes.get(code);
      codes.delete(code); // Consume even on a wrong verifier. No await between lookup and deletion.
      if(!entry||entry.expiry<=now)return finish(400,'Invalid app code.');
      if(!isKey(request.verifier)||!equal(digest(request.verifier),entry.challenge))return finish(400,'Invalid app code.');
      res.setHeader('Content-Type','application/json');
      // A non-member's code (the app asked for one) carries only a request-to-join token.
      if(entry.request)return finish(403,JSON.stringify({outcome:'invitedOnly',request:entry.request,...(entry.name?{name:entry.name}:{})}));
      if(entry.epoch!==accounts.epoch(entry.email))return finish(400,'Invalid app code.');
      return finish(200,JSON.stringify({session:signSession(entry.email,secret,entry.epoch)}));
    }
    // Sign in with Apple (iPhone only): {identityToken, nonce, name?, invite?} → {session}, or 403 {outcome:'invitedOnly'}.
    if(url.pathname==='/auth/apple/token'&&req.method==='POST'&&verifyApple){
      const reply=(status,value)=>{res.setHeader('Content-Type','application/json');finish(status,JSON.stringify(value));};
      if(rateLimited(req,Date.now()))return reply(429,{outcome:'limited'});
      const request=await readBody(req,16384);
      const claims=await verifyApple(request?.identityToken,request?.nonce);
      if(!claims)return reply(400,{outcome:'failed'});
      const subject=subjectOf('apple',claims.sub),name=appleName(request.name);
      const account={provider:'apple',key:claims.sub,email:claims.email,name};
      const member=accounts.member(subject)||(isInviteToken(request.invite)?join(request.invite,account):null);
      if(member===false)return reply(400,{outcome:'failed'});
      if(!member){
        accounts.wait(account);
        return reply(403,{outcome:'invitedOnly',request:signRequest(secret,account),...(name?{name}:{})});
      }
      accounts.remember(subject,{email:claims.email,name});
      const known=accounts.member(subject);
      // Apple's name is whatever the person typed: it names only their own library, never a linked one.
      if(known.login.startsWith('apple:'))people.seed(known.login,name||known.name||(claims.email?claims.email.split('@')[0]:''));
      return reply(200,{session:signSession(subject,secret,known.epoch)});
    }
    // Request access, from the not-invited page (form + signed cookie, same origin only) or the app (JSON + token).
    if(url.pathname==='/auth/request'&&req.method==='POST'){
      const native=/^application\/json\b/i.test(req.headers['content-type']||'');
      const reply=(status,outcome)=>{res.setHeader('Content-Type','application/json');finish(status,JSON.stringify({outcome}));};
      if(!native&&req.headers.origin!==origin)return finish(403,'Cross-origin request refused.');
      if(rateLimited(req,Date.now()))return native?reply(429,'limited'):googlePage(res,'limited');
      const form=native?await readBody(req,4096):await readForm(req);
      const who=verifyRequest(native?form?.request:cookieValue(req,requestCookie),secret);
      if(!who)return native?reply(400,'failed'):googlePage(res,'failed');
      const name=typeof form?.name==='string'?form.name.replace(/\s+/g,' ').trim().slice(0,60):'';
      const note=typeof form?.note==='string'?form.note.trim().slice(0,280):'';
      const outcome=accounts.request({...who,name:name||who.name,note,typed:!!name&&name!==who.name});
      if(outcome==='new')onRequest?.({name:name||who.name});
      if(!native)res.setHeader('Set-Cookie',cookie(requestCookie,'',0));
      if(outcome==='member')return native?reply(200,'member'):redirect(res,'/auth/google/start');
      // A declined request (7-day cooldown) looks the same, and records nothing.
      return native?reply(200,'requested'):googlePage(res,'requested');
    }
    // An invite link (never on the private listeners): sign in with Google or open the iPhone app.
    const invitePath=url.pathname.match(/^\/invite\/([^/]*)$/);
    if(invitePath&&['GET','HEAD'].includes(req.method)){
      const token=invitePath[1];
      return invitePage(res,accounts.invite(token)?token:null);
    }
    const start=url.pathname==='/auth/google/start';
    if(req.method!=='GET'||(!start&&url.pathname!=='/auth/google/callback'))return finish(404,'Not found');
    const now=Date.now();
    if(start){
      const app=url.searchParams.get('app')==='1',challenge=app?url.searchParams.get('app_challenge'):null;
      if(app&&!isKey(challenge))return finish(400,'A valid app challenge is required.');
      const invite=url.searchParams.get('invite');
      // An invite travels only in the signed flow cookie, never in a URL Google sees.
      // requests=1: this app can ask to join, so a non-member's callback hands it a request token (through its code).
      const flow={state:(app?appStatePrefix:'')+random(),nonce:random(),verifier:random(),expiry:now+flowSeconds*1000,
        path:safeReturn(url.searchParams.get('return')),challenge,...(isInviteToken(invite)?{invite}:{}),
        ...(app&&url.searchParams.get('requests')==='1'?{requests:true}:{})};
      const payload=encode(JSON.stringify(flow));
      if(payload.length>3700)return googlePage(res,'failed');
      res.setHeader('Set-Cookie',cookie(flowCookie,payload+'.'+mac(secret,'oauth|'+payload),flowSeconds));
      const query=new URLSearchParams({client_id:clientId,redirect_uri:callback,response_type:'code',scope:'openid email profile',
        state:flow.state,nonce:flow.nonce,code_challenge:digest(flow.verifier),
        code_challenge_method:'S256',prompt:'select_account'});
      // An explicit empty fragment prevents a private share link fragment from following the redirect to Google.
      return redirect(res,'https://accounts.google.com/o/oauth2/v2/auth?'+query+'#');
    }
    res.setHeader('Set-Cookie',cookie(flowCookie,'',0));
    const signed=cookieValue(req,flowCookie)?.split('.'),state=url.searchParams.get('state');
    // Without a trusted cookie the marker can only select a fixed failure response.
    if(signed?.length!==2||!equal(signed[1],mac(secret,'oauth|'+signed[0])))
      return state?.startsWith(appStatePrefix)?redirect(res,'routecrafter://signed-in?error=failed'):googlePage(res,'failed');
    const flow=JSON.parse(Buffer.from(signed[0],'base64url').toString()),code=url.searchParams.get('code');
    // With a signed cookie, only its challenge determines the destination.
    const failure=(outcome,email)=>flow.challenge
      ?redirect(res,'routecrafter://signed-in?error='+outcome)
      :googlePage(res,outcome,flow.path,email);
    const invalid=()=>failure('failed');
    if(flow.expiry<=now||!equal(flow.state,state))return invalid();
    if(flow.challenge&&url.searchParams.get('error')==='access_denied')return failure('cancelled');
    if(url.searchParams.has('error')||!code)return invalid();
    if(rateLimited(req,now))return failure('limited');
    let claims;
    try{
      // Only trust an ID token delivered directly by Google's TLS token endpoint for this code and verifier.
      const reply=await fetchToken('https://oauth2.googleapis.com/token',{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
        body:new URLSearchParams({grant_type:'authorization_code',code,client_id:clientId,client_secret:clientSecret,redirect_uri:callback,code_verifier:flow.verifier})});
      if(!reply.ok)return invalid();
      const jwt=(await reply.json()).id_token.split('.');
      if(jwt.length!==3)return invalid();
      claims=JSON.parse(Buffer.from(jwt[1],'base64url').toString());
    }catch{return invalid();}
    if(!claims||!['accounts.google.com','https://accounts.google.com'].includes(claims.iss)||claims.aud!==clientId||
      !Number.isFinite(claims.exp)||claims.exp<=Date.now()/1000||!equal(claims.nonce,flow.nonce)||
      typeof claims.sub!=='string'||!claims.sub||claims.sub.length>255||claims.email_verified!==true||typeof claims.email!=='string'||!claims.email)return invalid();
    const email=claims.email.toLowerCase();
    const account={provider:'google',key:email,email,name:claims.name};
    let member=accounts.member(email);
    if(!member&&flow.invite){
      // Check the Google pin before spending the invite: a different account with this email must not use it up.
      const pin=accounts.pinned(email);
      if(pin&&pin!==claims.sub)return failure('changed');
      member=join(flow.invite,account);
      if(member===false)return invalid();
    }
    if(!member){
      accounts.wait(account);
      const request=signRequest(secret,account);
      if(flow.challenge&&flow.requests){
        const appCode=random();
        makeRoom(codes,1000,Date.now());
        codes.set(appCode,{request,name:claims.name,challenge:flow.challenge,expiry:Date.now()+60000});
        return redirect(res,'routecrafter://signed-in?error=invitedOnly&code='+appCode);
      }
      if(flow.challenge)return failure('invitedOnly');
      res.setHeader('Set-Cookie',[cookie(flowCookie,'',0),cookie(requestCookie,request,requestSeconds)]);
      return googlePage(res,'invitedOnly',flow.path,email,undefined,{name:claims.name});
    }
    if(!accounts.acceptSubject(email,claims.sub))return failure('changed');
    const {login,epoch}=member;
    const name=claims.name||login;
    people.seed(login,name);
    if(flow.challenge){
      const issued=Date.now(),appCode=random();
      makeRoom(codes,1000,issued);
      codes.set(appCode,{email,name,epoch,challenge:flow.challenge,expiry:issued+60000});
      return redirect(res,'routecrafter://signed-in?code='+appCode);
    }
    res.setHeader('Set-Cookie',[cookie(flowCookie,'',0),cookie(sessionCookie,signSession(email,secret,epoch),sessionSeconds)]);
    return redirect(res,flow.path);
  };
}
