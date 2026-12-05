// Apple push notifications (APNs) to the Route Crafter iPhone app, with a token-based key (a .p8 from Apple Developer →
// Keys). Configured by APNS_KEY_PATH (the .p8, kept on the server, never in the repo), APNS_KEY_ID, APNS_TEAM_ID and
// APNS_TOPIC (the app's bundle id). Without them nothing is sent.
import http2 from 'node:http2';
import {createPrivateKey,createSign} from 'node:crypto';
import {readFileSync} from 'node:fs';

const HOSTS={production:'https://api.push.apple.com',sandbox:'https://api.sandbox.push.apple.com'};
export const tokenOK=s=>typeof s==='string'&&/^(?:[0-9a-f]{2}){32,100}$/i.test(s);
const appleId=s=>typeof s==='string'&&/^[A-Z0-9]{10}$/.test(s);
const b64url=v=>Buffer.from(v).toString('base64url');

export class Apns{
  constructor({key,keyId,teamId,topic,now=()=>Date.now(),connect=http2.connect}){Object.assign(this,{key,keyId,teamId,topic,now,connect});this.token=null;}
  static fromEnv(env=process.env){
    const {APNS_KEY_PATH:path,APNS_KEY_ID:keyId,APNS_TEAM_ID:teamId,APNS_TOPIC:topic}=env;
    if(!path||!keyId||!teamId||!topic)return null;
    try{return new Apns({key:createPrivateKey(readFileSync(path)),keyId,teamId,topic});}catch(e){console.error('Push notifications are off: the APNs key could not be read.',e.message);return null;}
  }
  /** The provider token: an ES256 JWT, reused for 40 minutes (Apple refuses one older than an hour or renewed too often). */
  jwt(){
    if(this.token&&this.now()-this.token.at<40*60000)return this.token.value;
    const head=b64url(JSON.stringify({alg:'ES256',kid:this.keyId})),claims=b64url(JSON.stringify({iss:this.teamId,iat:Math.floor(this.now()/1000)}));
    const signature=createSign('SHA256').update(head+'.'+claims).sign({key:this.key,dsaEncoding:'ieee-p1363'}).toString('base64url');
    this.token={at:this.now(),value:`${head}.${claims}.${signature}`};return this.token.value;
  }
  /** Sends an alert to one device; resolves {status, reason}. 410, or 400 BadDeviceToken: the token is gone (drop it). */
  send(deviceToken,env,{title,body,data={}}){
    return new Promise(resolve=>{
      let client,timer,finished=false;
      const finish=(status,reason,timestamp)=>{if(finished)return;finished=true;clearTimeout(timer);client?.destroy();resolve({status,reason,...(Number.isSafeInteger(timestamp)?{timestamp}:{})});};
      try{
        if(!tokenOK(deviceToken)||typeof env!=='string'||!Object.hasOwn(HOSTS,env)||!appleId(this.keyId)||!appleId(this.teamId)||
          typeof this.topic!=='string'||!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(this.topic)||this.topic.length>255||this.key.asymmetricKeyDetails?.namedCurve!=='prime256v1')
          return finish(0,'Invalid APNs configuration or device');
        if(typeof title!=='string'||typeof body!=='string'||Object.hasOwn(data,'aps'))return finish(0,'Invalid alert');
        const payload=JSON.stringify({...data,aps:{alert:{title,body},sound:'default'}});
        if(Buffer.byteLength(payload)>4096)return finish(0,'PayloadTooLarge');
        const authorization='bearer '+this.jwt();
        client=this.connect(HOSTS[env]);client.on('error',e=>finish(0,e.message));
        timer=setTimeout(()=>finish(0,'Timeout'),15000);
        const req=client.request({':method':'POST',':path':'/3/device/'+deviceToken,authorization,'apns-topic':this.topic,
          'apns-push-type':'alert','apns-priority':'10','content-type':'application/json'});
        let status=0,text='';
        req.on('response',h=>{status=h[':status'];});req.on('data',c=>{if(text.length<4096)text+=c;});
        req.on('end',()=>{let error;try{error=JSON.parse(text);}catch{}finish(status,error?.reason||'',error?.timestamp);});
        req.on('error',e=>finish(0,e.message));req.on('close',()=>finish(0,'Stream closed'));
        req.end(payload);
      }catch(e){finish(0,e.message);}
    });
  }
}
