// Live editing of one route: a Server-Sent Events stream per open editor, so everyone with the route open learns of a
// new version within a moment, and sees who else is there and which point they last touched. Presence is kept in
// memory only, never stored. Each connection carries its own access check, run before every event and on every
// heartbeat: a revoked or narrowed grant, a deleted route or a member removed from the server closes the stream.
const MAX_PER_LOGIN=20;
// A phone that stops reading (asleep, lost signal) would make the server hold every event for it: past this much unsent
// output the stream is dropped, and the browser reconnects (and catches up) when it reads again.
const MAX_UNSENT=128*1024;

export function streamBudget(maxStreams=Number(process.env.LIVE_MAX_STREAMS||2000)){
  const limit=Number.isFinite(maxStreams)?Math.max(100,Math.min(10000,Math.trunc(maxStreams))):2000;
  return {size:0,byLogin:new Map(),maxStreams:limit,maxUnsent:Math.min(MAX_UNSENT,Math.floor(256*2**20/limit))};
}
// The server constructs route/account and group streams separately. Only their budget is shared.
const sharedBudget=streamBudget();

export class Live {
  constructor({heartbeat=25000,maxStreams,budget=maxStreams===undefined?sharedBudget:streamBudget(maxStreams)}={}){
    this.rooms=new Map();this.budget=budget;
    this.timer=setInterval(()=>this.recheck(true),heartbeat);this.timer.unref?.();
  }
  get size(){return this.budget.size;}
  get byLogin(){return this.budget.byLogin;}
  get maxStreams(){return this.budget.maxStreams;}
  // Only the first removal counts, even if both sockets close after end() or the room has since reopened.
  remove(conn){
    const set=this.rooms.get(conn.room);if(!set?.delete(conn))return false;
    if(!set.size)this.rooms.delete(conn.room);
    this.budget.size--;const left=this.byLogin.get(conn.limitKey)-1;
    if(left)this.byLogin.set(conn.limitKey,left);else this.byLogin.delete(conn.limitKey);
    return true;
  }
  /** Open a stream. `check()` says whether this connection may still see the route. */
  join(room,req,res,{login,name,color,client,check,hello}){
    // Presence is the shared library login. Only the quota uses the signed email.
    const limitKey=req.googleEmail??login,count=this.byLogin.get(limitKey)||0;
    if(this.size>=this.maxStreams||count>=MAX_PER_LOGIN){res.writeHead(429,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:'Too many open live connections.'}));}
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store','Connection':'keep-alive','X-Accel-Buffering':'no'});
    res.flushHeaders?.();
    // Long-lived public streams must still have a valid Google session when access is rechecked.
    const stillAllowed=req.googleSessionValid?()=>req.googleSessionValid()&&check():check;
    const conn={room,res,login,limitKey,name,color,client,check:stillAllowed,focus:null,at:Date.now()};
    let set=this.rooms.get(room);if(!set)this.rooms.set(room,set=new Set());set.add(conn);
    this.budget.size++;this.byLogin.set(limitKey,count+1);
    const leave=()=>{if(this.remove(conn))this.presence(room);};
    req.on('close',leave);res.on('close',leave);
    if(this.allowed(conn)){this.send(conn,'hello',hello);this.presence(room);}else this.close(conn,'access');
    return conn;
  }
  // A write after end() throws and would stop the server: an ended stream is never written to again.
  frame(event,data){return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;}
  send(conn,event,data,text=this.frame(event,data)){return this.write(conn,text);}
  write(conn,text){const res=conn.res;if(res.destroyed||res.writableEnded)return false;res.write(text);if(res.writableLength>this.budget.maxUnsent){res.destroy();return false;}return true;}
  close(conn,reason){if(!this.remove(conn))return;
    this.send(conn,'gone',{reason});if(!conn.res.writableEnded&&!conn.res.destroyed)conn.res.end();
    // The others see them leave now (the stream's own 'close' finds it already gone).
    this.presence(conn.room);}
  /** Tell everyone in the room (whose access still holds) about an event. */
  // `only`: tell just the connections of that login (the route's owner, for suggestions).
  broadcast(room,event,data,only){let text;
    for(const c of [...(this.rooms.get(room)||[])]){
      if(only&&c.login!==only)continue;
      if(!this.allowed(c))this.close(c,'access');
      else this.send(c,event,data,text??=this.frame(event,data));
    }}
  // The access check reads the database, on a timer and inside other people's saves: one that fails must neither stop
  // the server (an error thrown in the heartbeat is uncaught) nor fail the save being announced. No answer is no access.
  allowed(conn){try{return !!conn.check();}catch{console.error('Live access check failed.');return false;}}
  /** Who is here: each connection sees the others (another device of the same person included). */
  presence(room){const set=this.rooms.get(room);if(!set)return;
    for(const c of [...set]){if(!this.allowed(c)){this.close(c,'access');continue;}
      // Client ids stay on the server: knowing another tab's id would let someone hide their saves from it.
      this.send(c,'presence',[...set].filter(o=>o!==c).map(o=>({login:o.login,name:o.name,color:o.color,focus:o.focus,self:o.login===c.login})));}}
  /** A connection's latest touched point (or null), from its own client id. */
  focus(room,client,login,point){const c=[...(this.rooms.get(room)||[])].find(c=>c.client===client&&c.login===login);if(!c)return false;c.focus=point;c.at=Date.now();this.presence(room);return true;}
  /** Close every connection whose access has ended (after a revoke or a member change); heartbeat the rest. */
  // A stream that is already over (its 'close' never reached us) is taken out too: it would otherwise count against
  // its person's limit until the server restarts.
  recheck(ping=false){for(const set of [...this.rooms.values()])for(const c of [...set]){if(c.res.destroyed||c.res.writableEnded)this.close(c,'closed');else if(!this.allowed(c))this.close(c,'access');else if(ping)this.write(c,': ping\n\n');}}
  end(room,reason){for(const c of [...(this.rooms.get(room)||[])])this.close(c,reason);}
}
