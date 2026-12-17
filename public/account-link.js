// Both names come from the same verified Google session. Never infer a link
// from the last person to use this browser.
const parse=text=>{try{return JSON.parse(text);}catch{return null;}};
const time=value=>{
  const stamp=value?.updatedAt??value?.savedAt??value?.endedAt??value?.points?.at?.(-1)?.time??value?.startedAt??value;
  return typeof stamp==='number'?stamp:typeof stamp==='string'?Date.parse(stamp)||0:0;
};
const offline='route-crafter-offline',draft='route-crafter-draft';

function copyKeys(email,login,target,sources){
  const read=k=>localStorage.getItem(k);
  const keys=Array.from({length:localStorage.length},(_,i)=>localStorage.key(i));
  const fromDraft=read(draft+':'+email),toDraft=read(draft+':'+login);
  const useDraft=fromDraft&&(!toDraft||fromDraft===toDraft||time(parse(fromDraft))>time(parse(toDraft)));
  for(const key of keys){
    let dest,linkedDraft=false;
    const source=sources.find(prefix=>key.startsWith(prefix+'/recording/')||key.startsWith(prefix+'/create/'));
    if(source){
      dest=target+key.slice(source.length);
    }else if(key===draft+':'+email+':imported'||key===draft+':'+email+':exported'){
      dest=draft+':'+login+key.slice((draft+':'+email).length);linkedDraft=true;
    }else if(key.endsWith(':'+email)){
      const name=key.slice(0,-email.length-1);
      if(!['route-crafter-view','route-crafter-view-3d','route-crafter-plan-open',draft,'route-crafter-recording',
            'route-crafter-base','route-crafter-conflict-copies','made-folders'].includes(name)&&
         !name.startsWith('route-crafter-bookmark-failed-'))continue;
      dest=name+':'+login;
      linkedDraft=[draft,'route-crafter-base','route-crafter-plan-open'].includes(name);
    }else continue;
    let value=read(key);
    const previous=read(dest),item=parse(value);
    if(item?.recordedBy===email)value=JSON.stringify({...item,recordedBy:login});
    if(value===previous||value===null||(linkedDraft&&toDraft&&fromDraft&&!useDraft))continue;
    if(previous!==null){
      if(!(linkedDraft?useDraft:time(item)>time(parse(previous))))continue;
      const backup='before-link:'+email+':'+dest;
      if(read(backup)===null)localStorage.setItem(backup,previous);
    }
    localStorage.setItem(dest,value);
  }
}

function open(name,store,create){
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open(name);
    req.onupgradeneeded=()=>{
      if(!create){req.transaction.abort();resolve(null);return;}
      req.result.createObjectStore(store,store==='packs'?{keyPath:'id'}:undefined);
    };
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error);
  });
}
async function rows(name,store){
  const db=await open(name,store,false);
  if(!db)return new Map();
  try{return await new Promise((resolve,reject)=>{
    const tx=db.transaction(store),s=tx.objectStore(store),keys=s.getAllKeys(),values=s.getAll();
    tx.oncomplete=()=>resolve(new Map(keys.result.map((key,i)=>[key,values.result[i]])));
    tx.onabort=()=>reject(tx.error);
  });}finally{db.close();}
}
async function save(name,store,entries){
  if(!entries.size)return;
  const db=await open(name,store,true);
  try{await new Promise((resolve,reject)=>{
    const tx=db.transaction(store,'readwrite'),s=tx.objectStore(store);
    for(const [key,value] of entries)store==='packs'?s.put(value):s.put(value,key);
    tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
  });}finally{db.close();}
}

async function copyDatabase(source,target,store,email,login){
  const incoming=await rows(source,store);
  if(!incoming.size)return;
  const current=await rows(target,store),changes=new Map(),backup=new Map();
  const newerTrip=time(incoming.get('savedAt'))>time(current.get('savedAt'));
  for(const [original,value] of incoming){
    const key=String(original).startsWith('route-crafter-bookmark-failed-')&&original.endsWith(':'+email)
      ?original.slice(0,-email.length)+login:original;
    const previous=current.get(key);
    if(!current.has(key)){changes.set(key,value);continue;}
    if(store==='data'&&['routes','activities','markups','bookmark-writes'].includes(key)&&Array.isArray(previous)&&Array.isArray(value)){
      const id=item=>key==='bookmark-writes'?item.key:item.id;
      const merged=new Map(previous.map(item=>[id(item),item]));
      for(const item of value)if(!merged.has(id(item))||time(item)>time(merged.get(id(item))))merged.set(id(item),item);
      changes.set(key,[...merged.values()]);
    }else if(time(value)>time(previous)||(!time(value)&&!time(previous)&&newerTrip))changes.set(key,value);
    if(changes.has(key))backup.set(key,previous);
  }
  // Preserve displaced versions, including pack manifests (the tile sweeper
  // checks every route-crafter-packs database). Tile bytes stay on this origin.
  if(backup.size){
    const archive=target+'/before-link/'+email;
    // A retry after a partial copy must not overwrite the original backup.
    for(const key of (await rows(archive,store)).keys())backup.delete(key);
    await save(archive,store,backup);
  }
  await save(target,store,changes);
}

export async function migrateLink(email,login,target,emailOwnsLegacy){
  // The first account must still be able to reopen its originals after unlinking.
  const sources=[offline+':'+email,offline+':'+login].filter(name=>name!==target);
  if(emailOwnsLegacy&&target!==offline)sources.push(offline);
  copyKeys(email,login,target,sources);
  for(const source of sources){
    await copyDatabase(source,target,'data',email,login);
    await copyDatabase(source.replace('offline','packs'),target.replace('offline','packs'),'packs',email,login);
  }
}
