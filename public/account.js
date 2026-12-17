import {migrateLink} from './account-link.js';

// Browser storage is per person: on a shared device, each library login gets its own draft,
// unsent recording and offline library. The last signed-in login is remembered so the right
// data opens offline, before the server can be asked who is signed in.
const loginKey='route-crafter-login',claimKey='route-crafter-legacy-owner';
const read=k=>{try{return localStorage.getItem(k)||'';}catch{return '';}};
const write=(k,v)=>{try{localStorage.setItem(k,v);}catch{}};
// The native shell has already checked /api/session. Use that account before
// reading drafts or offline data, even on an origin last used by someone else.
const boot=globalThis.window?.plannerBoot,nativeLogin=boot?.account;
export const login=nativeLogin||read(loginKey);
if(nativeLogin)write(loginKey,login);
// Data saved before storage was per person belongs to the first login seen on this device.
const linkKey=owner=>'route-crafter-link:'+owner;
const linked=(email,owner)=>'route-crafter-linked:'+JSON.stringify([email,owner]);
const email=(boot?.googleEmail||read(linkKey(login)))?.toLowerCase();
const migrating=login&&email&&email!==login&&!read(linked(email,login));
if(login&&!read(claimKey))write(claimKey,login);
const ownsLegacy=!login||read(claimKey)===login;
export const storageKey=name=>{
  if(!login)return name;
  const key=`${name}:${login}`;
  // Hand the pre-existing (un-namespaced) draft or recording to its owner once.
  const legacy=ownsLegacy&&read(name);
  if(legacy&&!read(key)){write(key,legacy);if(read(key)!==legacy)return name;try{localStorage.removeItem(name);}catch{}}
  return key;
};
export const offlineDatabase=ownsLegacy?'route-crafter-offline':`route-crafter-offline:${login}`;
if(migrating){
  const migrate=async()=>{
    if(read(linked(email,login)))return; // another tab finished while we waited
    await migrateLink(email,login,offlineDatabase,read(claimKey)===email);
    localStorage.setItem(linked(email,login),'1');
  };
  try{
    if(globalThis.navigator?.locks)await navigator.locks.request(offlineDatabase+'/link',migrate);
    else await migrate();
  }catch{ /* Leave the originals and retry on the next load if storage is unavailable. */ }
}
export const failedBookmarkPrefix='route-crafter-bookmark-failed-';
// Returns true when the signed-in person changed and the page must reload into their own storage.
export function rememberLogin(current,googleEmail){
  const next=current?.toLowerCase(),source=googleEmail?.toLowerCase();
  if(!next)return false;
  const pending=source&&source!==next&&!read(linked(source,next))&&read(linkKey(next))!==source;
  if(pending)write(linkKey(next),source);
  if(next===login)return !!pending&&read(linkKey(next))===source;
  write(loginKey,next);return true;
}

// A full store can outlast the connection. Only failed flushes exhaust the
// retry budget. Never interrupt an edit, export a stale draft or delete it.
export function plannerHandoff(busy,flush,now=()=>performance.now()){
  let delay=0,retryAt=0;
  return ()=>{
    if(busy())return false;
    const remaining=retryAt-now();
    if(remaining>0)return {retryAfter:Math.ceil(remaining/1000)};
    if(flush()){delay=retryAt=0;return captureDraft();}
    if(delay===60){delay=retryAt=0;return null;}
    delay=Math.min(60,delay?delay*2:3);
    retryAt=now()+delay*1000;
    return {retryAfter:delay};
  };
}

// WebKit isolates localStorage by origin. Only the editor, its merge base and
// sheet position travel with the phone. Recordings and credentials never do.
export function captureDraft(){
  if(!login)return null;
  const key=storageKey('route-crafter-draft'),draft=read(key);
  if(!draft)return null;
  write(key+':exported','1');
  return JSON.stringify({id:crypto.randomUUID(),login,draft,base:read(storageKey('route-crafter-base')),plan:read(storageKey('route-crafter-plan-open'))});
}

export function restoreDraft(snapshot,keepLocal){
  if(!snapshot||!login)return;
  const item=JSON.parse(snapshot),key=storageKey('route-crafter-draft');
  if(item.login!==login||!item.id||read(key+':imported')===item.id)return;
  const incoming=JSON.parse(item.draft);
  if(!Array.isArray(incoming?.points)||!Array.isArray(incoming.checkpoints))return;
  const previous=read(key);
  if(previous&&previous!==item.draft&&!read(key+':exported'))keepLocal(JSON.parse(previous));
  localStorage.setItem(key,item.draft);
  localStorage.setItem(key+':imported',item.id);
  for(const [name,value] of [['route-crafter-base',item.base],['route-crafter-plan-open',item.plan]]){
    const slot=storageKey(name);
    if(value)localStorage.setItem(slot,value);else localStorage.removeItem(slot);
  }
}

// The flat adapter uses [lat,lng] and 256 px zoom levels. The 3D scene uses
// [lng,lat] and 512 px levels. Validate stored data before constructing either map.
export function startingMapView(flat,terrain){
  const validPlace=(lat,lng)=>Number.isFinite(lat)&&Math.abs(lat)<=85&&Number.isFinite(lng)&&Math.abs(lng)<=180;
  if(Array.isArray(terrain?.center)&&terrain.center.length===2&&validPlace(terrain.center[1],terrain.center[0])&&
     [terrain.zoom,terrain.pitch,terrain.bearing].every(Number.isFinite)){
    const [lng,lat]=terrain.center,zoom=Math.max(0,Math.min(18.5,terrain.zoom));
    const base=['topo','terrain','satellite','hybrid','street','mapbox'].includes(terrain.base)?terrain.base:'topo';
    const camera={center:[lng,lat],zoom,pitch:Math.max(0,Math.min(80,terrain.pitch)),bearing:terrain.bearing,base};
    return {view:{center:[lat,lng],zoom:zoom+1,bearing:camera.bearing},camera};
  }
  if(flat&&validPlace(flat.lat,flat.lng)&&Number.isFinite(flat.zoom)){
    return {view:{center:[flat.lat,flat.lng],zoom:Math.min(20,Math.max(2,flat.zoom)),bearing:Number.isFinite(flat.bearing)?flat.bearing:0},camera:null};
  }
  return {view:null,camera:null};
}

// A link always owns the camera. Its fit animates once the launch cover has lifted.
export function deepLinkFit(pending){
  return {animate:!pending};
}

export function shouldLocateOnLaunch(view,camera,route,hash){
  return !view&&!camera&&!route&&!hash;
}
