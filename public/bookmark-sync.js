import {storageKey,failedBookmarkPrefix} from './account.js';

export const bookmarkAccount=login=>({headers:login?{'X-RC-Account':login}:{}});
export const accountChanged=e=>e.status===409&&/account changed/i.test(e.body?.error||e.message);

// A queued edit records the fields it saw. Replay can preserve a rename made elsewhere,
// recognize an already-acknowledged drop, and refuse to overwrite another move.
export function bookmarkWrite(base,patch){
  const {queued,pending,...original}=base;
  return {key:crypto.randomUUID(),id:original.id,original,patch,create:!original.updatedAt&&!queued};
}

export function localBookmarks(items,writes){
  const result=new Map(items.map(item=>[item.id,item]));
  for(const w of writes)result.set(w.id,{...(result.get(w.id)||w.original),...w.patch,queued:true});
  return [...result.values()];
}

export async function sendBookmark(write,api,options,replay=false){
  const {id,original,patch,create}=write,path='markups/'+id;
  if(create)return api(path,'PUT',{...original,...patch,createId:id},options);
  let base=original;
  if(replay){
    base=await api(path,'GET',undefined,options);
    const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
    const changed=Object.keys(patch).filter(k=>!equal(patch[k],base[k]));
    if(!changed.length)return base;
    if(changed.some(k=>!equal(original[k],base[k]))){
      const error=Error('This bookmark changed on another device.');error.status=409;throw error;
    }
  }
  return api(path,'PUT',{...base,...patch,baseUpdatedAt:base.updatedAt},options);
}

export async function replayBookmarks(writes,{api,account,queueMarkup,offline,toast}){
  try{
    for(const write of writes)await queueMarkup(write.id,async()=>{
      try{await sendBookmark(write,api,account,true);}
      catch(e){
        if(!(e.status>=400&&e.status<500)||e.status===401||accountChanged(e))throw e;
        const key=storageKey(failedBookmarkPrefix+write.key);
        // Per-write keys keep simultaneous failures in different tabs from replacing each other.
        try{localStorage.setItem(key,JSON.stringify(write));}
        catch{await offline.saveJSON(key,write);} // A bookmark photo can exceed the localStorage quota.
        toast((write.patch.name||write.original.name)+' could not sync. '+e.message);
      }
      await offline.updateBookmarkWrites(all=>all.filter(w=>w.key!==write.key));
    });
  }catch(e){return e;} // Preserve the remaining writes in order. Library reads can still proceed.
}
