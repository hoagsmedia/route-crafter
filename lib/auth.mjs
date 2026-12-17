import {timingSafeEqual} from 'node:crypto';
// Requests from a trusted reverse proxy arrive on a separate loopback listener (PROXY_PORT).
// The proxy has verified the visitor and forwards the login with a shared secret.
// Trust the login only with that secret, and only for an invited account.
export function caddyIdentity(req,secret,allowedLogins){
  const given=req.headers['x-rc-proxy'],login=req.headers['x-tailnet-login'];
  if(typeof secret!=='string'||secret.length<32||typeof given!=='string')return null;
  const a=Buffer.from(given),b=Buffer.from(secret);
  if(a.length!==b.length||!timingSafeEqual(a,b))return null;
  if(typeof login!=='string'||!allowedLogins.has(login.toLowerCase()))return null;
  return {login:login.toLowerCase(),name:login};
}

export function tailscaleIdentity(req,allowedLogins){
  // Identity headers are trusted only on the Unix socket owned by this service.
  // Tailscale Serve strips client-supplied identity headers before setting its own.
  if(req.socket.remoteAddress!==undefined)return null;
  const login=req.headers['tailscale-user-login'];
  if(typeof login!=='string'||!allowedLogins.has(login.toLowerCase()))return null;
  const name=req.headers['tailscale-user-name'];
  return {login,name:typeof name==='string'&&!name.startsWith('=?')?name:login};
}

// Loopback-only TCP modes must reject foreign Host names: a DNS-rebinding page
// sends same-origin requests (often without Origin) under the attacker's name.
const loopbackHosts=new Set(['localhost','127.0.0.1','[::1]']);
export function loopbackHostAllowed(req){
  const host=req.headers.host;
  if(typeof host!=='string')return false;
  try{return loopbackHosts.has(new URL('http://'+host).hostname);}catch{return false;}
}

// publicOrigin may list several exact origins (comma-separated), e.g. a new address and the old one during a rename.
export function requestOriginAllowed(req,publicOrigin,googleOrigin){
  const origin=req.headers.origin;
  // Native API clients do not send Origin; authentication still applies.
  if(origin===undefined)return true;
  if(req.viaPublic)return typeof googleOrigin==='string'&&origin===googleOrigin;
  if(origin===googleOrigin)return false;
  if(typeof origin!=='string')return false;
  try{
    const parsed=new URL(origin);
    if(!['http:','https:'].includes(parsed.protocol)||parsed.origin!==origin)return false;
    // Serve may rewrite Host for its Unix-socket backend. Compare with the
    // configured external origin, never client-supplied forwarding headers.
    return publicOrigin?publicOrigin.split(',').map(s=>s.trim()).includes(origin):parsed.host===req.headers.host;
  }catch{return false;}
}
