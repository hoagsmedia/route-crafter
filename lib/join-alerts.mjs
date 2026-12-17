import {clean} from './members.mjs';
// "<name> asked to join Route Crafter." on the owner's iPhones (the push tokens permit alerts register), opening
// Settings › Members. Only the name travels: never the note or an email. At most 20 an hour; Members.request already
// limits each requester to one in 24 hours. Without APNs configured nothing is sent.
export class JoinAlerts{
  constructor({db,apns,owner,now=()=>Date.now(),log=console}){Object.assign(this,{db,apns,owner,now,log});this.recent=[];}
  async notify(name){
    if(!this.apns||!this.owner)return 0;
    const now=this.now();
    this.recent=this.recent.filter(t=>t>now-3600000);
    if(this.recent.length>=20)return 0;
    this.recent.push(now);
    const who=clean(name,60)||'Someone';
    const message={title:'Route Crafter',body:`${who} asked to join Route Crafter.`,data:{open:'members'}};
    let delivered=0;
    for(const t of this.db.prepare('SELECT token,env,updated FROM push_tokens WHERE owner=?').all(this.owner)){
      const r=await this.apns.send(t.token,t.env,message);
      if(r.status===200)delivered++;
      else if(r.status===410||r.reason==='BadDeviceToken'||r.reason==='Unregistered'){
        if(r.timestamp==null||r.timestamp>=Date.parse(t.updated))this.db.prepare('DELETE FROM push_tokens WHERE token=? AND updated=?').run(t.token,t.updated);
      }else this.log.warn?.(`Join request push not delivered (${r.status})`);
    }
    return delivered;
  }
}
