import {createHash,generateKeyPairSync,sign} from 'node:crypto';

// A stand-in for Apple's signing keys and identity tokens (never contacts Apple).
export function appleKeys(...kids){
  const pairs=new Map(kids.map(kid=>[kid,generateKeyPairSync('rsa',{modulusLength:2048})]));
  const jwks=(...only)=>({keys:(only.length?only:kids).map(kid=>({...pairs.get(kid).publicKey.export({format:'jwk'}),kid,alg:'RS256',use:'sig'}))});
  function token(claims,{kid=kids[0],alg='RS256',signer=kid}={}){
    const now=Math.floor(Date.now()/1000);
    const head=Buffer.from(JSON.stringify({alg,kid})).toString('base64url');
    const body=Buffer.from(JSON.stringify({iss:'https://appleid.apple.com',aud:'com.example.routecrafter',iat:now,exp:now+600,sub:'001234.abcdef.0001',...claims})).toString('base64url');
    return head+'.'+body+'.'+sign('RSA-SHA256',Buffer.from(head+'.'+body),pairs.get(signer).privateKey).toString('base64url');
  }
  return {jwks,token};
}
export const hashed=nonce=>createHash('sha256').update(nonce).digest('hex');
