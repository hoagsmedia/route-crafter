// Display units. Storage and the API always use metres; only presentation changes.
// The choice is 'device' (follow this phone or computer), 'imperial' or 'metric'. Inside the iPhone app the app keeps
// the choice (its lock screen card and native screens use it too): it sends it here as an 'appunits' event, with the
// iPhone's own measurement system, and a choice made here is sent back to it.
const key='route-crafter-units',deviceKey='route-crafter-device-units';
// The choice also follows the account to every device (syncAccountUnits): when it was made, and whether the server
// has it yet. A choice made offline is shown at once and sent when the server answers again.
const atKey='route-crafter-units-at',pendingKey='route-crafter-units-pending';
const read=k=>{try{return localStorage.getItem(k);}catch{return null;}};
const write=(k,v)=>{try{localStorage.setItem(k,v);}catch{}};
const valid=v=>v==='metric'||v==='imperial';
const app=()=>/RouteCrafterApp\//.test(navigator.userAgent)?window.webkit?.messageHandlers?.routecrafter:null;
// Outside the app: miles where the browser's first language's likely region uses them (US, Liberia, Myanmar, the UK).
function guess(){const tag=navigator.languages?.[0]||navigator.language||'en-US';let region;
  try{region=new Intl.Locale(tag).maximize().region;}catch{}
  return !region||['US','LR','MM','GB'].includes(region)?'imperial':'metric';}
const deviceUnits=()=>{const v=read(deviceKey);return valid(v)?v:guess();};
if(globalThis.window?.plannerBoot){
  const {units,deviceUnits}=window.plannerBoot;
  if(valid(deviceUnits))write(deviceKey,deviceUnits);
  // A choice made on the app's own Settings screen while this page was closed is a new choice, to send to the account.
  if(valid(units)||units==='device'){const before=read(key);write(key,units);if(before&&before!==units){write(atKey,String(Date.now()));write(pendingKey,'1');}}
}
let choice=(v=>valid(v)||v==='device'?v:'device')(read(key));
let current=valid(choice)?choice:deviceUnits();
export const units=()=>current;
export const unitsChoice=()=>choice;
function apply(){const before=current;current=valid(choice)?choice:deviceUnits();if(current!==before)window.dispatchEvent(new CustomEvent('unitschange'));}
export function setUnits(value,{fromApp=false,fromAccount=false,at}={}){
  const before=choice;choice=valid(value)?value:'device';write(key,choice);
  if(fromAccount){write(atKey,String(at));try{localStorage.removeItem(pendingKey);}catch{}}
  else if(choice!==before){write(atKey,String(Date.now()));write(pendingKey,'1');window.dispatchEvent(new CustomEvent('unitschosen'));}
  if(!fromApp)try{app()?.postMessage({type:'units',units:choice});}catch{}
  apply();window.dispatchEvent(new CustomEvent('unitschoicechange'));
}
globalThis.window?.addEventListener('appunits',e=>{const {choice:fromApp,device}=e.detail||{};if(valid(device))write(deviceKey,device);
  // The app has no choice yet (first launch of this version): it adopts the one made here.
  if(fromApp==null){try{app()?.postMessage({type:'units',units:choice});}catch{}apply();return;}
  setUnits(fromApp,{fromApp:true});});
const trim=(m,unit)=>{
  const digits=Math.round(m/(unit/100))>=1000?1:2;
  const scale=digits===2?100:10,n=Math.round(m/(unit/scale))/scale;
  return n.toLocaleString('en-US',{useGrouping:false,minimumFractionDigits:digits,maximumFractionDigits:digits});
};
// Long distances: "3.42 mi" / "5.50 km".
export function distanceParts(m){return current==='metric'?{value:trim(m,1000),unit:'km'}:{value:trim(m,1609.344),unit:'mi'};}
export const formatDistance=m=>{const p=distanceParts(m);return `${p.value} ${p.unit}`;};
// Heights and short lengths: "1,487 ft" / "453 m".
export const formatElevation=m=>(Math.sign(m)*Math.round(Math.abs(elevationValue(m)))||0).toLocaleString()+' '+elevationUnit();
export const formatLength=m=>m<800?formatElevation(m):formatDistance(m);
export const elevationValue=m=>current==='metric'?m:m/0.3048;
export const elevationUnit=()=>current==='metric'?'m':'ft';
export function formatMinutes(value){const minutes=Math.max(1,Math.round(value));return minutes<60?`${minutes} min`:`${Math.floor(minutes/60)} h ${String(minutes%60).padStart(2,'0')} min`;}
// The estimate alone: moving time and the pace's source took the panel's room and said little.
export function showPace(element,effort){
  element.replaceChildren();
  if(effort)element.append((effort.approximate?'≈ ':'')+formatMinutes(effort.trailMinutes));
}

export const formatTemperature=f=>Number.isFinite(f)?Math.round(current==='metric'?(f-32)/1.8:f)+(current==='metric'?'°C':'°F'):'—';

/** Brings this device and the account into line. `account` is {units, at} from /api/session when already read.
 * A choice not yet sent is sent (the server keeps the latest of the two); otherwise a later one from another device is
 * adopted. `api(path, method, body)` is the app's request function. */
export async function syncAccountUnits(api,account){
  const at=Number(read(atKey))||0;
  if(read(pendingKey)==='1'){
    const sent=choice,{units:stored}=await api('me','PUT',{units:sent,at});
    if(read(atKey)!==String(at)||choice!==sent)return;// chosen again meanwhile: that one goes next
    try{localStorage.removeItem(pendingKey);}catch{}
    account=stored;
  }else if(account===undefined)account=(await api('session'))?.user?.units;
  if(account&&(account.units==='device'||valid(account.units))&&account.at>at&&account.units!==choice)setUnits(account.units,{fromAccount:true,at:account.at});
  else if(account&&account.units===choice&&account.at>at)write(atKey,String(account.at));
}
