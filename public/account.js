// Browser storage is per person: on a shared device, each Tailscale login gets its own draft,
// unsent recording and offline library. The last signed-in login is remembered so the right
// data opens offline, before the server can be asked who is signed in.
const loginKey='route-crafter-login',claimKey='route-crafter-legacy-owner';
const read=k=>{try{return localStorage.getItem(k)||'';}catch{return '';}};
const write=(k,v)=>{try{localStorage.setItem(k,v);}catch{}};
export const login=read(loginKey);
// Data saved before storage was per person belongs to the first login seen on this device.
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
export const failedBookmarkPrefix='route-crafter-bookmark-failed-';
// Returns true when the signed-in person changed and the page must reload into their own storage.
export function rememberLogin(current){const next=(current||'').toLowerCase();if(!next||next===login)return false;write(loginKey,next);return true;}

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
