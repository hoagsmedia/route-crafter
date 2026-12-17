// The health endpoint always answers with this JSON. A captive portal can return a successful HTML page.
export async function serverAnswers(){
  const control=new AbortController(),timer=setTimeout(()=>control.abort(),5000);
  try{
    const r=await fetch('/healthz',{cache:'no-store',redirect:'error',signal:control.signal});
    if(!r.headers.get('content-type')?.includes('application/json'))return false;
    const body=await r.json();
    return r.ok?body?.ok===true:([401,403].includes(r.status)&&typeof body?.error==='string');
  }catch{return false;}finally{clearTimeout(timer);}
}

// `signal` that also gives up after `ms` (TimeoutError). Without AbortSignal.any (Safari before 17.4): `signal` alone.
export const withTimeout=(signal,ms)=>!AbortSignal.timeout?signal:!signal?AbortSignal.timeout(ms):AbortSignal.any?AbortSignal.any([signal,AbortSignal.timeout(ms)]):signal;

// Check a slow request independently. Let uploads, expensive queries and slow tiles finish.
export async function serverFetch(input,options){
  const suspect=()=>window.dispatchEvent(new Event('server-check'));
  const slow=setTimeout(suspect,8000);
  try{return await fetch(input,options);}
  catch(error){if(error.name!=='AbortError'||options?.signal?.reason?.name==='TimeoutError')suspect();throw error;}
  finally{clearTimeout(slow);}
}

export function googleSignIn(body,beforeLeaving,notice){
  if(body?.signIn!=='/welcome')return false;
  const welcome='/welcome?return='+encodeURIComponent(location.pathname+location.search+location.hash);
  const native=window.webkit?.messageHandlers?.routecrafter;
  function leave(){
    if(native)native.postMessage({type:'googleSessionEnded'});
    else location.replace(welcome);
  }
  if(beforeLeaving?.()!==false)leave();
  else if(notice&&!notice.querySelector('a')){
    const link=document.createElement('a');
    link.href=welcome;link.textContent='Sign in';
    link.onclick=event=>{
      event.preventDefault();
      if(beforeLeaving()!==false||window.confirm('Storage is still full. Signing in will discard unsaved changes or recording data. Continue?'))leave();
    };
    notice.replaceChildren('Signed out. Storage full. ',link);
    notice.hidden=false;
  }
  return true;
}

export function monitorServer(recovered){
  const banner=document.createElement('div');
  banner.id='server-banner';banner.hidden=true;
  banner.innerHTML='<span role="status"></span><button type="button" data-retry aria-label="Retry">↻</button><button type="button" data-dismiss aria-label="Dismiss connection message">×</button>';
  document.body.prepend(banner);
  const retry=banner.querySelector('[data-retry]');
  const native=/RouteCrafterApp\//.test(navigator.userAgent);
  let state='',dismissed=false,poll,deferred,pending,confirm,confirming=false,lastCheck=0,generation=0,savedAt=null;
  const dismissKey='route-crafter-connection-dismissed';
  try{dismissed=sessionStorage.getItem(dismissKey)==='1';}catch{}
  // The one place that says weather on screen is a forecast saved with an offline map (offline-forecast.js), and when it was saved.
  const saved=()=>new Date(savedAt).toLocaleString([],{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
  function message(){
    if(state==='offline')return savedAt?`You're offline. Showing saved maps and the forecast saved ${saved()}.`:"You're offline. Saved offline maps still work.";
    // A browser can't tell a weak signal from Tailscale being off (the iPhone app can, and says which): name both, signal first.
    if(document.documentElement.dataset.auth==='google')return savedAt?`Can't reach your server. Forecast saved ${saved()}.`:"Can't reach your server. Saved offline maps still work.";
    return savedAt?`Can't reach your server. Showing saved maps and the forecast saved ${saved()}. Weak signal, or the server is unreachable.`:
      "Can't reach your server. Weak signal, or the server is unreachable. Saved offline maps still work.";
  }
  // One line: the short text shows; the whole sentence is its tooltip and what a screen reader hears.
  const setText=()=>{const t=banner.querySelector('[role=status]');t.textContent=short();t.title=t.ariaLabel=message();};
  function short(){
    if(state==='offline')return savedAt?`Offline · forecast from ${saved()}`:'Offline · saved maps work';
    if(document.documentElement.dataset.auth==='google')return 'No server connection';
    return 'No server · weak signal or unreachable';
  }
  // The iPhone app shows its own connection banner (this one stays hidden there); it is told about the saved forecast too.
  const tellApp=()=>{if(native)window.webkit?.messageHandlers?.routecrafter?.postMessage({type:'serverStatus',unreachable:!!state,...(state&&savedAt?{forecastSavedAt:savedAt}:{})});};
  function show(next){
    if(!next){if(dismissed){dismissed=false;try{sessionStorage.removeItem(dismissKey);}catch{}}}
    if(next===state)return;
    state=next;if(document.documentElement)document.documentElement.dataset.server=state?'down':'';
    banner.hidden=native||!state||dismissed;
    if(state)setText();
    window.dispatchEvent(new Event(state?'server-unreachable':'server-recovered'));
    tellApp();
    clearInterval(poll);
    if(state&&!dismissed)poll=setInterval(()=>{if(!document.hidden)check();},15000);
    if(!state)recovered();
  }
  window.addEventListener('saved-forecast',e=>{
    const next=e.detail?.savedAt||null,first=next&&!savedAt;savedAt=next;
    if(!state)return;
    tellApp();setText();
    // Weather from a saved forecast has just appeared: a dismissed banner comes back to say so.
    if(first&&dismissed){dismissed=false;try{sessionStorage.removeItem(dismissKey);}catch{}banner.hidden=native;clearInterval(poll);poll=setInterval(()=>{if(!document.hidden)check();},15000);}
  });
  function resetCheck(){
    generation++;pending=null;clearTimeout(deferred);clearTimeout(confirm);confirming=false;retry.disabled=false;
  }
  function answered(){
    resetCheck();if(!navigator.onLine)return;
    if(native&&!state)tellApp(); // A newer API reply cancels a native health probe still in flight.
    show('');
  }
  // `doubt` (true only for a check prompted by slow or failed tiles): a burst of map tiles can make one health reply
  // late on a busy server, so a first miss is asked again in 3 s before the banner says the server cannot be reached.
  async function check(doubt){
    if(!navigator.onLine){resetCheck();show('offline');return;}
    if(pending)return pending;
    const started=++generation;clearTimeout(deferred);clearTimeout(confirm);confirming=false;
    lastCheck=Date.now();retry.disabled=true;
    pending=serverAnswers().then(ok=>{
      if(started!==generation)return;
      if(!ok&&doubt===true&&!state&&navigator.onLine){confirming=true;confirm=setTimeout(check,3000);return;}
      show(!navigator.onLine?'offline':ok?'':'unreachable');
    }).finally(()=>{if(started===generation){pending=null;retry.disabled=false;}});
    return pending;
  }
  function suspect(){
    if(!navigator.onLine)return check();
    // A second look already due in 3 s is left to run: more tile errors meanwhile must not keep putting it off.
    if(pending||confirming||(state&&!dismissed))return;
    const wait=lastCheck+15000-Date.now();
    clearTimeout(deferred);
    if(wait>0)deferred=setTimeout(()=>check(true),wait);else check(true);
  }
  retry.onclick=check;
  banner.querySelector('[data-dismiss]').onclick=()=>{
    dismissed=true;banner.hidden=true;clearInterval(poll);
    try{sessionStorage.setItem(dismissKey,'1');}catch{}
  };
  window.addEventListener('server-check',suspect);
  navigator.serviceWorker?.addEventListener('message',e=>{if(e.data==='server-check')suspect();});
  window.addEventListener('online',()=>check(native));
  window.addEventListener('offline',check);
  window.addEventListener('visibilitychange',()=>{if(!document.hidden&&state)check();});// bubbles from the document
  if(!navigator.onLine)check();
  return {answered,suspect};
}
