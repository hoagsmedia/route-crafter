// Provider data only. No incoming request headers or account details are forwarded.
export function externalCache({request=fetch,now=Date.now,contact=process.env.NWS_CONTACT}={}){
  const cache=new Map(),pending=new Map(),backoff=new Map(),active=new Map(),failures=new Map();
  const unavailable=()=>Object.assign(Error('Data provider is temporarily unavailable.'),{status:503});
  let bytes=0;
  // `pick` keeps only the fields a caller reads (an NWS grid is ~1 MB of JSON, most of it unused).
  return function external(url,ttl=600000,pick){
    const key=url.href,host=url.hostname,hit=cache.get(key);
    if(hit&&now()-hit.time<(hit.missing?3600000:ttl))return hit.missing?Promise.reject(unavailable()):Promise.resolve(hit.value);
    if(pending.has(key))return pending.get(key);
    if((backoff.get(host)||0)>now()||(active.get(host)||0)>=8)return Promise.reject(unavailable());
    function store(value,size,missing=false){
      const old=cache.get(key);if(old){bytes-=old.size;cache.delete(key);}
      cache.set(key,{value,size,missing,time:now()});bytes+=size;
      while(cache.size>100||bytes>32e6){const [k,v]=cache.entries().next().value;bytes-=v.size;cache.delete(k);}
    }
    active.set(host,(active.get(host)||0)+1);
    const job=(async()=>{
      const agent=host==='api.weather.gov'?`(RouteCrafter, ${contact?.trim()||'no-contact-set'})`:'RouteCrafter/0.2 personal planner';
      let r;
      // A provider that is down (timeouts, refused connections, server errors) is left alone for 30 s after three
      // failures in a row, instead of every request waiting out its own 20 s timeout against it.
      const failed=()=>{const n=(failures.get(host)||0)+1;if(n<3)return failures.set(host,n);failures.delete(host);backoff.set(host,Math.max(backoff.get(host)||0,now()+30000));};
      try{r=await request(url,{signal:AbortSignal.timeout(20000),redirect:'error',headers:{'User-Agent':agent}});}catch{failed();throw unavailable();}
      if(r.status>=500)failed();else failures.delete(host);
      try{
        if(r.status===429||r.status===503){
          const retry=r.headers.get('retry-after');
          const delay=retry&&/^\d+$/.test(retry)?Number(retry)*1000:Date.parse(retry)-now();
          backoff.set(host,Math.max(backoff.get(host)||0,now()+(Number.isFinite(delay)?Math.max(1000,delay):60000)));
        }
        if(r.status===404&&host==='api.weather.gov'&&url.pathname.startsWith('/points/'))store(null,0,true);
        // An unread body would hold its connection open until garbage collection.
        if(!r.ok||Number(r.headers.get('content-length'))>8e6){try{await r.body?.cancel?.();}catch{}throw unavailable();}
        const text=await r.text();if(text.length>8e6)throw unavailable();
        const parsed=JSON.parse(text),value=pick?pick(parsed):parsed;store(value,pick?JSON.stringify(value).length:text.length);return value;
      }catch{throw unavailable();}
    })().finally(()=>{pending.delete(key);active.set(host,active.get(host)-1);});
    pending.set(key,job);return job;
  };
}
