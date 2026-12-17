import http from 'node:http';

// Keep the full history for negative assertions. A waiter consumes exactly one event.
export function openStream(socketPath,path,login,decode=data=>({data})){
  const events=[],waiters=[];
  let response,buffer='',ended=false;
  function push(event){
    events.push(event);
    const index=waiters.findIndex(w=>w.type===event.event);
    if(index<0)return;
    const [waiter]=waiters.splice(index,1);
    clearTimeout(waiter.timer);
    event.used=true;
    waiter.resolve(event.data);
  }
  function next(type){
    const seen=events.find(e=>e.event===type&&!e.used);
    if(seen){
      seen.used=true;
      return Promise.resolve(seen.data);
    }
    return new Promise((resolve,reject)=>{
      const waiter={type,resolve};
      waiter.timer=setTimeout(()=>{
        waiters.splice(waiters.indexOf(waiter),1);
        reject(Error('No '+type+' event'));
      },3000);
      waiters.push(waiter);
    });
  }
  const headers=login==null?{}:{'Tailscale-User-Login':login};
  const ready=new Promise((resolve,reject)=>{
    http.get({socketPath,path,headers},res=>{
      response=res;
      resolve(res.statusCode);
      res.setEncoding('utf8');
      res.on('data',chunk=>{
        buffer+=chunk;
        const frames=buffer.split('\n\n');
        buffer=frames.pop();
        for(const frame of frames){
          const event=/^event: (.*)$/m.exec(frame)?.[1];
          if(event)push({event,...decode(JSON.parse(/^data: (.*)$/m.exec(frame)[1]))});
        }
      });
      res.on('end',()=>{ended=true;push({event:'end',data:null});});
    }).on('error',reject);
  });
  return {ready,events,next,get ended(){return ended;},close:()=>response?.destroy()};
}
