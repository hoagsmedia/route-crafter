import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {withTimeout,serverAnswers,monitorServer,googleSignIn} from '../public/reachability.js';

test('a fresh health reply or an access refusal confirms the server, a captive portal or timeout does not',async t=>{
  let reply;
  t.mock.method(globalThis,'fetch',async(path,options)=>{
    assert.equal(path,'/healthz');assert.equal(options.cache,'no-store');assert.equal(options.redirect,'error');
    if(reply instanceof Error)throw reply;return reply;
  });
  for(const [response,expected] of [
    [Response.json({ok:true}),true],[Response.json({error:'Forbidden'},{status:403}),true],
    [new Response('<html>Sign in</html>'),false],[Response.json({login:'portal'}),false],
    [new TypeError('network'),false],[new DOMException('slow','TimeoutError'),false],
  ]){reply=response;assert.equal(await serverAnswers(),expected);}
});

test('the offline banner shows saved forecast times, recovers and reports the next outage',async t=>{
  t.mock.timers.enable({apis:['setInterval','setTimeout','Date'],now:100000});
  const status={},dismiss={},retry={},banner={hidden:true,querySelector:s=>({'[role=status]':status,'[data-dismiss]':dismiss,'[data-retry]':retry})[s]};
  const win=new EventTarget();let online=false,up=false,reloads=0,checks=0,recoveries=0;
  win.addEventListener('server-recovered',()=>{recoveries++;assert.equal(document.documentElement.dataset.server,'');});
  Object.assign(globalThis,{window:win,document:{documentElement:{dataset:{}},createElement:()=>banner,body:{prepend(){}}}});
  Object.defineProperty(navigator,'onLine',{configurable:true,get:()=>online});
  t.after(()=>{delete navigator.onLine;delete globalThis.window;delete globalThis.document;});
  t.mock.method(globalThis,'fetch',async()=>{checks++;if(!up)throw new TypeError('network');return Response.json({ok:true});});
  const flush=()=>new Promise(setImmediate);
  const monitor=monitorServer(()=>reloads++);
  assert.equal(status.title,"You're offline. Saved offline maps still work.");assert.equal(checks,0);assert.equal(status.textContent,'Offline · saved maps work');
  const savedAt='2026-11-23T17:40:00Z',when=new Date(savedAt).toLocaleString([],{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
  dismiss.onclick();assert.equal(banner.hidden,true);
  win.dispatchEvent(new CustomEvent('saved-forecast',{detail:{savedAt}}));
  assert.equal(status.title,`You're offline. Showing saved maps and the forecast saved ${when}.`);
  assert.equal(banner.hidden,false);// a saved forecast now on screen brings a dismissed banner back
  win.dispatchEvent(new CustomEvent('saved-forecast',{detail:{savedAt:null}}));
  assert.equal(status.title,"You're offline. Saved offline maps still work.");
  online=true;win.dispatchEvent(new Event('online'));await flush();
  assert.match(status.title,/Can't reach your server/);assert.equal(banner.hidden,false);
  t.mock.timers.tick(15000);await flush();assert.equal(checks,2);
  dismiss.onclick();t.mock.timers.tick(15000);await flush();assert.equal(checks,2);
  win.dispatchEvent(new Event('server-check'));await flush();assert.equal(banner.hidden,true);
  up=true;win.dispatchEvent(new Event('online'));await flush();assert.equal(reloads,1);
  monitor.answered();assert.equal(recoveries,1,'successful settings requests do not trigger another recovery fetch');
  // Tile trouble alone: one missed health reply is asked again before the banner shows.
  up=false;t.mock.timers.tick(15000);win.dispatchEvent(new Event('server-check'));await flush();assert.equal(banner.hidden,true);
  t.mock.timers.tick(3000);await flush();assert.equal(banner.hidden,false);
  up=true;await retry.onclick();assert.equal(banner.hidden,true);assert.equal(reloads,2);
  // With the server really down, tile errors that keep coming do not put off the second look.
  up=false;t.mock.timers.tick(15000);win.dispatchEvent(new Event('server-check'));await flush();
  for(let i=0;i<3;i++){t.mock.timers.tick(1000);win.dispatchEvent(new Event('server-check'));await flush();}
  assert.equal(banner.hidden,false);
});

test('the caller or the deadline can abort a timed request',{timeout:1000},async()=>{
  assert.equal(withTimeout(undefined,10).aborted,false);
  const user=new AbortController(),both=withTimeout(user.signal,60000);user.abort();assert.equal(both.aborted,true);
  const late=withTimeout(new AbortController().signal,5);await new Promise(resolve=>late.addEventListener('abort',resolve,{once:true}));
  assert.equal(late.aborted,true);assert.equal(late.reason.name,'TimeoutError');
});

test('Google 401 flushes edits before leaving the web or native planner, staying put if storage fails',t=>{
  const events=[],body={signIn:'/welcome'},flush=()=>events.push('saved');
  globalThis.window={};
  globalThis.location={pathname:'/',search:'?route=abc',hash:'#plan',replace:url=>events.push(url)};
  t.after(()=>{delete globalThis.window;delete globalThis.location;});
  assert.equal(googleSignIn({signIn:'//other.example'},flush),false);
  assert.equal(googleSignIn(body,()=>false),true);
  assert.deepEqual(events,[]);
  assert.equal(googleSignIn(body,flush),true);
  assert.deepEqual(events,['saved','/welcome?return=%2F%3Froute%3Dabc%23plan']);
  window.webkit={messageHandlers:{routecrafter:{postMessage:message=>events.push(message.type)}}};
  googleSignIn(body,()=>false);
  googleSignIn(body,flush);
  assert.deepEqual(events.slice(2),['saved','googleSessionEnded']);
});

test('a full store keeps the planner open with one sign-in link until saved or explicitly discarded',t=>{
  const app=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
  const section=(start,end)=>app.slice(app.indexOf(start),app.indexOf(end,app.indexOf(start)));
  const source=section('let persistTimer=', '// Typing')+section('function setRecFull(', "window.addEventListener('pagehide'");
  const welcome='/welcome?return=%2F%3Froute%3Dabc%23plan';
  const exits=[],toasts=[],writes=[],prompts=[];
  let full=true,discard=false,shown=0,link;
  const notice={hidden:true,querySelector:()=>link,replaceChildren(message,a){
    assert.equal(message.trim(),'Signed out. Storage full.');shown++;link=a;
  }};
  globalThis.document={createElement:tag=>{assert.equal(tag,'a');return {};}};
  globalThis.location={pathname:'/',search:'?route=abc',hash:'#plan',replace:url=>exits.push(url)};
  globalThis.window={confirm:message=>{prompts.push(message);return discard;}};
  t.after(()=>{delete globalThis.window;delete globalThis.location;delete globalThis.document;});
  const ctx={doc:{},$:()=>({value:'New name'}),draftKey:'draft',storageBanner:notice,
    localStorage:{removeItem(){},setItem(key,value){if(full)throw Error('Quota');writes.push([key,JSON.parse(value)]);}},
    toast:text=>toasts.push(text),clearTimeout,watch:null,recFull:false,recRetry:null,clearInterval,setInterval:()=>1,
    recording:{points:[1]},recordSlot:'track',recSaved:0};
  const flush=runInNewContext(source+'persistTimer=1;flushLocal',ctx);
  const ended=()=>googleSignIn({signIn:'/welcome'},flush,notice);
  const click=()=>link.onclick({preventDefault(){}});
  ended();ended();
  assert.equal(shown,1);assert.equal(notice.hidden,false);
  assert.equal(link.textContent,'Sign in');assert.equal(link.href,welcome);
  assert.deepEqual(prompts,[]);assert.deepEqual(exits,[]);
  click();
  assert.match(prompts[0],/discard/);assert.deepEqual(exits,[]);
  assert.deepEqual(toasts,['Storage full. Keep this page open.']);
  full=false;click();
  assert.deepEqual(writes,[['draft',{name:'New name'}]]);
  assert.deepEqual(exits,[welcome]);assert.equal(prompts.length,1);

  // A recording alone can block the native exit, even when the draft is safe.
  link=null;notice.hidden=true;full=true;ctx.watch=1;
  window.webkit={messageHandlers:{routecrafter:{postMessage:message=>exits.push(message.type)}}};
  ended();ended();click();
  assert.equal(shown,2);assert.equal(notice.hidden,false);assert.deepEqual(exits,[welcome]);
  discard=true;click();
  assert.deepEqual(exits,[welcome,'googleSessionEnded']);
});
