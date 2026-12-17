// TestFlight invites for approved members through the App Store Connect API. Configured by ASC_KEY_ID, ASC_ISSUER_ID,
// ASC_BETA_GROUP_ID and the key file ASC_KEY_PATH (default /asc/AuthKey.p8: an App Store Connect API key, kept on the
// server, never in the repo). Without them the owner adds testers by hand. Never logs the key, the token or addresses.
import {createPrivateKey,createSign} from 'node:crypto';
import {readFileSync} from 'node:fs';

const API='https://api.appstoreconnect.apple.com/v1';
const b64url=v=>Buffer.from(v).toString('base64url');
export const ascFormats={key:/^[A-Z0-9]{10}$/,issuer:/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,group:/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^[0-9]{1,20}$/};

/** First and last name for App Store Connect: the last word is the last name. */
export function splitName(name){
  const words=String(name||'').replace(/\s+/g,' ').trim().split(' ').filter(Boolean);
  return words.length<2?{firstName:words[0]||'',lastName:''}:{firstName:words.slice(0,-1).join(' '),lastName:words.at(-1)};
}

export class TestFlight{
  constructor({key,keyId,issuerId,groupId,fetch:fetcher=(...a)=>fetch(...a),now=()=>Date.now()}){Object.assign(this,{key,keyId,issuerId,groupId,fetcher,now});this.token=null;}
  static fromEnv(env=process.env){
    const {ASC_KEY_ID:keyId,ASC_ISSUER_ID:issuerId,ASC_BETA_GROUP_ID:groupId}=env,path=env.ASC_KEY_PATH||'/asc/AuthKey.p8';
    if(!keyId||!issuerId||!groupId)return null;
    if(!ascFormats.key.test(keyId)||!ascFormats.issuer.test(issuerId)||!ascFormats.group.test(groupId)){console.error('TestFlight invites are off: invalid App Store Connect settings.');return null;}
    try{return new TestFlight({key:createPrivateKey(readFileSync(path)),keyId,issuerId,groupId});}
    catch{console.error('TestFlight invites are off: the App Store Connect key could not be read.');return null;}
  }
  /** ES256 JWT for App Store Connect: 20 minutes, renewed after 15. */
  jwt(){
    const now=this.now();
    if(this.token&&now-this.token.at<15*60000)return this.token.value;
    const iat=Math.floor(now/1000);
    const head=b64url(JSON.stringify({alg:'ES256',kid:this.keyId,typ:'JWT'})),claims=b64url(JSON.stringify({iss:this.issuerId,iat,exp:iat+1200,aud:'appstoreconnect-v1'}));
    const signature=createSign('SHA256').update(head+'.'+claims).sign({key:this.key,dsaEncoding:'ieee-p1363'}).toString('base64url');
    this.token={at:now,value:`${head}.${claims}.${signature}`};
    return this.token.value;
  }
  async #call(method,path,body){
    const reply=await this.fetcher(API+path,{method,redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{authorization:'Bearer '+this.jwt(),...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
    let data=null;try{data=await reply.json();}catch{}
    return {status:reply.status,data};
  }
  /** Invites an email to the beta group: {status:'invited'} or {status:'failed', reason}. An existing tester counts. */
  async invite({email,name}){
    if(typeof email!=='string'||!email.includes('@'))return {status:'failed',reason:'No email address'};
    const group={type:'betaGroups',id:this.groupId},short=r=>`App Store Connect ${r.status}${r.data?.errors?.[0]?.code?' '+String(r.data.errors[0].code).slice(0,60):''}`;
    try{
      const created=await this.#call('POST','/betaTesters',{data:{type:'betaTesters',attributes:{email,...splitName(name)},relationships:{betaGroups:{data:[group]}}}});
      if(created.status===201)return {status:'invited'};
      if(created.status!==409)return {status:'failed',reason:short(created)};
      // Already a tester: make sure they are in the group.
      const found=await this.#call('GET','/betaTesters?limit=2&filter[email]='+encodeURIComponent(email));
      const id=found.status===200&&found.data?.data?.[0]?.id;
      if(!id)return {status:'failed',reason:short(found)};
      const added=await this.#call('POST',`/betaGroups/${encodeURIComponent(this.groupId)}/relationships/betaTesters`,{data:[{type:'betaTesters',id}]});
      return added.status===204||added.status===409?{status:'invited'}:{status:'failed',reason:short(added)};
    }catch(e){return {status:'failed',reason:e?.name==='TimeoutError'?'App Store Connect timed out':'App Store Connect unreachable'};}
  }
}
