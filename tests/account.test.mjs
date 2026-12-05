import {test} from 'node:test';
import assert from 'node:assert/strict';

// account.js reads localStorage when it loads; each scenario imports a fresh copy against a fake store.
const store=new Map();
globalThis.localStorage={getItem:k=>store.has(k)?store.get(k):null,setItem:(k,v)=>store.set(k,String(v)),removeItem:k=>store.delete(k)};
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
