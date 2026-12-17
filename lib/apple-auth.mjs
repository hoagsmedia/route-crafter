import {createHash,createPublicKey,verify} from 'node:crypto';

// Sign in with Apple from the iPhone app: the app sends Apple's identity token (a JWT) and the raw nonce it hashed
// into the request. Only a token signed by one of Apple's published keys, for this app, unexpired, carrying that
// nonce's SHA-256, is accepted, and each nonce only once.
// Your Apple team ID and the iPhone app's bundle ID (ios/project.yml).
export const APPLE_TEAM_ID=process.env.APPLE_TEAM_ID||'YOURTEAMID',APPLE_BUNDLE_ID=process.env.APPLE_BUNDLE_ID||'com.example.routecrafter';
const issuer='https://appleid.apple.com',keysURL='https://appleid.apple.com/auth/keys';
const keyHours=24,refetchSeconds=60,skewSeconds=60;

export function appleVerifier({fetchKeys=(...args)=>fetch(...args),audience=APPLE_BUNDLE_ID}={}){
  let keys=new Map(),fetchedAt=-Infinity,pending=null;
  const used=new Map();// SHA-256 nonce → token expiry (ms)
  async function load(){
    pending??=(async()=>{
      try{
        const reply=await fetchKeys(keysURL,{redirect:'error',signal:AbortSignal.timeout(5000)});
        if(!reply.ok)throw Error('Apple keys unavailable.');
        const next=new Map();
        for(const jwk of (await reply.json()).keys||[])
          if(jwk?.kty==='RSA'&&typeof jwk.kid==='string')try{next.set(jwk.kid,createPublicKey({key:jwk,format:'jwk'}));}catch{}
        keys=next;fetchedAt=Date.now();
      }finally{pending=null;}
    })();
    return pending;
  }
  async function key(kid){
    const now=Date.now();
    // Cached for at most a day. An unknown key id refetches (Apple rotates keys), at most once a minute.
    if(now-fetchedAt>keyHours*3600000||(!keys.has(kid)&&now-fetchedAt>refetchSeconds*1000))await load();
    return keys.get(kid);
  }
  /** The verified claims, or null. */
  return async function verifyApple(token,nonce){
    if(typeof token!=='string'||token.length>8192||typeof nonce!=='string'||nonce.length<16||nonce.length>256)return null;
    const parts=token.split('.');
    if(parts.length!==3)return null;
    let header,claims;
    try{header=JSON.parse(Buffer.from(parts[0],'base64url'));claims=JSON.parse(Buffer.from(parts[1],'base64url'));}catch{return null;}
    if(header?.alg!=='RS256'||typeof header.kid!=='string'||!claims||typeof claims!=='object')return null;
    let publicKey;
    try{publicKey=await key(header.kid);}catch{return null;}
    if(!publicKey||!verify('RSA-SHA256',Buffer.from(parts[0]+'.'+parts[1]),publicKey,Buffer.from(parts[2],'base64url')))return null;
    const now=Date.now()/1000,hashed=createHash('sha256').update(nonce).digest('hex');
    const audiences=Array.isArray(claims.aud)?claims.aud:[claims.aud];
    if(claims.iss!==issuer||!audiences.includes(audience)||audiences.length!==1||!Number.isFinite(claims.exp)||claims.exp<=now||
      !Number.isFinite(claims.iat)||claims.iat>now+skewSeconds||claims.nonce!==hashed||
      typeof claims.sub!=='string'||!claims.sub||claims.sub.length>255||/[^\x21-\x7e]/.test(claims.sub))return null;
    for(const [n,expiry] of used)if(expiry<=Date.now())used.delete(n);
    if(used.has(hashed))return null;
    if(used.size>=10000)used.delete(used.keys().next().value);
    used.set(hashed,claims.exp*1000);
    const verified=claims.email_verified===true||claims.email_verified==='true';
    return {sub:claims.sub,email:verified&&typeof claims.email==='string'?claims.email.toLowerCase():undefined};
  };
}

/** /.well-known/apple-app-site-association: invite links open the iPhone app. */
export const appSiteAssociation=JSON.stringify({applinks:{details:[{appIDs:[`${APPLE_TEAM_ID}.${APPLE_BUNDLE_ID}`],components:[{'/':'/invite/*'}]}]}});
