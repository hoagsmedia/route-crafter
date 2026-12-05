import test from 'node:test';
import assert from 'node:assert/strict';
import {serverAnswers,monitorServer} from '../public/reachability.js';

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

test('offline launch, timed checks, dismissal and recovery allow the next outage to be shown',async t=>{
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
