import {test} from 'node:test';
import assert from 'node:assert/strict';

// account.js reads localStorage when it loads; each scenario imports a fresh copy against a fake store.
const store=new Map();
globalThis.localStorage={get length(){return store.size;},key:i=>[...store.keys()][i],getItem:k=>store.has(k)?store.get(k):null,setItem:(k,v)=>store.set(k,String(v)),removeItem:k=>store.delete(k)};
let n=0;const load=()=>import(new URL('../public/account.js?'+(++n),import.meta.url));

test('the first person on a device keeps the existing draft; the next person starts clean',async()=>{
  store.clear();store.set('route-crafter-draft','{"name":"Alex draft"}');
  // Before anyone has signed in: legacy keys are used unchanged (offline startup still works).
  let a=await load();assert.equal(a.storageKey('route-crafter-draft'),'route-crafter-draft');assert.equal(a.offlineDatabase,'route-crafter-offline');
  assert.equal(a.rememberLogin('Alex@Example.com'),true,'first sign-in asks for a reload');
  a=await load();
  assert.equal(a.storageKey('route-crafter-draft'),'route-crafter-draft:alex@example.com');
  assert.equal(store.get('route-crafter-draft:alex@example.com'),'{"name":"Alex draft"}','existing draft goes to the first person');
  assert.equal(store.has('route-crafter-draft'),false);
  assert.equal(a.offlineDatabase,'route-crafter-offline','first person keeps the existing offline library');
  assert.equal(a.rememberLogin('alex@example.com'),false,'same person: no reload');
  // Someone else signs in on the same device.
  assert.equal(a.rememberLogin('sam@example.com'),true);
  const b=await load();
  assert.equal(b.storageKey('route-crafter-draft'),'route-crafter-draft:sam@example.com');
  assert.equal(store.get('route-crafter-draft:sam@example.com'),undefined,'Sam does not see Alex’s draft');
  assert.equal(b.offlineDatabase,'route-crafter-offline:sam@example.com');
  // Switching back restores Alex’s own storage.
  b.rememberLogin('alex@example.com');const c=await load();
  assert.equal(store.get(c.storageKey('route-crafter-draft')),'{"name":"Alex draft"}');
  assert.equal(c.offlineDatabase,'route-crafter-offline');
});

test('a full store keeps the legacy recording readable until its copy succeeds',async()=>{
  store.clear();store.set('route-crafter-login','owner');store.set('recording','GPS fixes');
  const a=await load(),set=localStorage.setItem;
  try{localStorage.setItem=()=>{throw Error('Quota exceeded');};
    assert.equal(a.storageKey('recording'),'recording');assert.equal(store.get('recording'),'GPS fixes');
  }finally{localStorage.setItem=set;}
  assert.equal(store.get(a.storageKey('recording')),'GPS fixes');assert.equal(store.has('recording'),false);
});

test('native handoff carries only the matching editor and merge base across origins',async t=>{
  store.clear();
  globalThis.window={plannerBoot:{account:'owner@github'}};
  t.after(()=>{delete globalThis.window;store.clear();});
  const a=await load(),draft=JSON.stringify({name:'Ridge',points:[{lat:1,lng:2}],checkpoints:[],routing:{legs:[]}});
  store.set(a.storageKey('route-crafter-draft'),draft);
  store.set(a.storageKey('route-crafter-base'),'base');
  store.set(a.storageKey('route-crafter-plan-open'),'peek');
  store.set(a.storageKey('route-crafter-recording'),'private recording');
  const snapshot=a.captureDraft();
  assert.ok(!snapshot.includes('private recording'));
  store.clear();
  window.plannerBoot.account='other@gmail.com';
  const other=await load();
  other.restoreDraft(snapshot,assert.fail);
  assert.equal(store.get(other.storageKey('route-crafter-draft')),undefined);
  window.plannerBoot.account='owner@github';
  const b=await load(),key=b.storageKey('route-crafter-draft');
  store.set(key,'{"name":"Independent draft"}');
  let local;
  b.restoreDraft(snapshot,old=>local=old);
  assert.equal(local.name,'Independent draft');
  assert.equal(store.get(key),draft);
  assert.equal(store.get(b.storageKey('route-crafter-base')),'base');
  assert.equal(store.get(b.storageKey('route-crafter-plan-open')),'peek');
  store.set(key,'{"name":"Newer edit"}');
  b.restoreDraft(snapshot,assert.fail);
  assert.equal(store.get(key),'{"name":"Newer edit"}');
});

test('failed flushes back off through 60 seconds then switch without exporting the draft',async()=>{
  store.clear();store.set('route-crafter-login','walker');
  const a=await load(),key=a.storageKey('route-crafter-draft');
  store.set(key,'saved here');
  let busy=false,ready=false,now=0,attempts=0;
  const prepare=a.plannerHandoff(()=>busy,()=>{attempts++;return ready;},()=>now);
  for(const seconds of [3,6,12,24,48,60]){
    assert.deepEqual(prepare(),{retryAfter:seconds});
    now+=1000;
    assert.deepEqual(prepare(),{retryAfter:seconds-1},'a network change cannot accelerate retries');
    now+=(seconds-1)*1000;
  }
  busy=true;assert.equal(prepare(),false);busy=false;
  assert.equal(prepare(),null);assert.equal(attempts,7);
  assert.equal(store.get(key),'saved here');assert.equal(store.has(key+':exported'),false);
  assert.deepEqual(prepare(),{retryAfter:3});
  now+=3000;ready=true;assert.equal(JSON.parse(prepare()).draft,'saved here');
  ready=false;assert.deepEqual(prepare(),{retryAfter:3});
});

// Just the two version-1 stores used by the planner. An aborted upgrade must
// leave a missing source absent, just as it does in a browser.
function databases(t){
  const dbs=new Map();
  globalThis.indexedDB={open(name){
    const req={};
    queueMicrotask(()=>{
      let aborted=false;
      req.transaction={abort(){aborted=true;}};
      req.result={close(){},createObjectStore(){dbs.set(name,new Map());},transaction(store){
        const data=dbs.get(name),tx={objectStore:()=>({
          getAllKeys:()=>({result:[...data.keys()]}),getAll:()=>({result:structuredClone([...data.values()])}),
          put:(value,key)=>data.set(store==='packs'?value.id:key,structuredClone(value))
        })};
        queueMicrotask(()=>tx.oncomplete());return tx;
      }};
      if(!dbs.has(name))req.onupgradeneeded();
      if(aborted)req.onerror();else req.onsuccess();
    });
    return req;
  }};
  t.after(()=>{delete globalThis.indexedDB;delete globalThis.window;store.clear();});
  return dbs;
}

test('a verified link copies email storage once, retaining both versions and preferring newer data',async t=>{
  store.clear();const dbs=databases(t),email='walker@gmail.com',login='guide@github';
  store.set('route-crafter-login',email);store.set('route-crafter-legacy-owner','another');
  const older={id:'ridge',updatedAt:'2026-01-01'},newer={...older,updatedAt:'2026-02-01'};
  const draft='route-crafter-draft:',db='route-crafter-offline:',packs='route-crafter-packs:';
  store.set(draft+email,JSON.stringify(newer));store.set(draft+login,JSON.stringify(older));
  store.set('route-crafter-base:'+email,'merge base');
  store.set(db+email+'/recording/1',JSON.stringify({recordedBy:email}));
  store.set('route-crafter-offline/recording/2','another owner');
  dbs.set('route-crafter-offline',new Map([['routes',[{id:'private'}]]]));
  dbs.set(db+email,new Map([['routes',[older,{id:'local'}]],['savedAt','2026-02-01'],['network',{paths:2}]]));
  dbs.set(db+login,new Map([['routes',[newer]],['savedAt','2026-01-01'],['network',{paths:1}]]));
  const pack=savedAt=>({id:'area',savedAt,urls:['tile']});
  dbs.set(packs+email,new Map([['area',pack('2026-02-01')]]));
  dbs.set(packs+login,new Map([['area',pack('2026-01-01')],['other',{id:'other'}]]));
  const before=await load();
  assert.equal(before.rememberLogin(login,email.toUpperCase()),true);
  const after=await load();
  assert.equal(after.offlineDatabase,db+login);
  assert.equal(store.get(draft+login),JSON.stringify(newer));
  assert.equal(store.get(draft+email),JSON.stringify(newer));
  assert.equal(store.get('before-link:'+email+':'+draft+login),JSON.stringify(older));
  assert.equal(store.get('route-crafter-base:'+login),'merge base');
  assert.equal(JSON.parse(store.get(db+login+'/recording/1')).recordedBy,login);
  assert.equal(JSON.parse(store.get(db+email+'/recording/1')).recordedBy,email);
  assert.equal(store.has(db+login+'/recording/2'),false);
  assert.deepEqual(dbs.get(db+login).get('routes'),[newer,{id:'local'}]);
  assert.deepEqual(dbs.get(db+login).get('network'),{paths:2});
  assert.deepEqual(dbs.get(db+email).get('routes'),[older,{id:'local'}]);
  assert.deepEqual(dbs.get(packs+login).get('area'),pack('2026-02-01'));
  assert.ok(dbs.get(packs+login).has('other'));
  assert.deepEqual(dbs.get(packs+login+'/before-link/'+email).get('area'),pack('2026-01-01'));
  assert.equal(after.rememberLogin(login,email),false);
  store.set(draft+login,'another edit');dbs.get(packs+login).delete('area');
  await load();
  assert.equal(store.get(draft+login),'another edit');assert.ok(!dbs.get(packs+login).has('area'));
});

test('native linking copies the first user’s legacy data and unlinking reopens the originals',async t=>{
  store.clear();const dbs=databases(t),email='first@gmail.com',login='first@github';
  const db='route-crafter-offline',packs='route-crafter-packs',slot='/recording/1';
  const original=JSON.stringify({recordedBy:email,points:[1,2]});
  store.set('route-crafter-login','unrelated');store.set('route-crafter-legacy-owner',email);
  store.set('route-crafter-draft:'+email,'{"updatedAt":1}');
  store.set('route-crafter-draft:'+login,'{"updatedAt":2}');
  store.set('route-crafter-view:unrelated','private');
  store.set(db+slot,original);
  store.set(db+'/create/1','queued');
  dbs.set(db,new Map([['routes',[{id:'old'}]]]));
  dbs.set(db+':'+login,new Map([['routes',[{id:'new'}]]]));
  dbs.set(packs,new Map([['ridge',{id:'ridge'}]]));
  globalThis.window={plannerBoot:{account:login,googleEmail:email}};
  const a=await load();
  assert.equal(a.offlineDatabase,db+':'+login);
  assert.equal(store.get('route-crafter-legacy-owner'),email);
  assert.equal(store.get(a.storageKey('route-crafter-draft')),'{"updatedAt":2}');
  assert.equal(store.get(a.storageKey('route-crafter-view')),undefined);
  assert.deepEqual(dbs.get(a.offlineDatabase).get('routes'),[{id:'new'},{id:'old'}]);
  assert.deepEqual(JSON.parse(store.get(a.offlineDatabase+slot)),{recordedBy:login,points:[1,2]});
  assert.equal(store.get(a.offlineDatabase+'/create/1'),'queued');
  assert.deepEqual(dbs.get(packs+':'+login).get('ridge'),{id:'ridge'});
  dbs.get(packs+':'+login).delete('ridge');
  store.delete(a.offlineDatabase+slot);
  window.plannerBoot={account:email,googleEmail:email};
  const unlinked=await load();
  assert.equal(unlinked.offlineDatabase,db);
  assert.deepEqual(dbs.get(db).get('routes'),[{id:'old'}]);
  assert.deepEqual(dbs.get(packs).get('ridge'),{id:'ridge'});
  assert.equal(store.get(db+slot),original);
  assert.equal(store.get(db+'/create/1'),'queued');
});

test('failed storage copies leave the source intact and retry on reload',async t=>{
  store.clear();databases(t);
  const email='a@example.org',login='a@github',key='route-crafter-draft:';
  globalThis.window={plannerBoot:{account:login,googleEmail:email}};
  store.set(key+email,'saved');
  const set=localStorage.setItem;
  try{
    localStorage.setItem=(k,v)=>{if(k===key+login)throw Error('full');set(k,v);};
    await load();assert.equal(store.get(key+email),'saved');assert.equal(store.has(key+login),false);
  }finally{localStorage.setItem=set;}
  await load();assert.equal(store.get(key+login),'saved');
});
