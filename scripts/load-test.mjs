#!/usr/bin/env node
// One authenticated library, many independent devices. Run it from another machine against your own server.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';

const usage = `node scripts/load-test.mjs --base https://your-server.example.ts.net:8443 [options]
  --bearer SESSION   public Google session (prefer RC_BEARER in the environment)
  --steps 1,5,10,25,50,100,200   increasing totals, max 500
  --hold 120         seconds at each level, after startup
  --gap 2            seconds between new devices (raise for slower uplinks)
  --area 36.4537,-118.1702,36.461,-118.176   two nearby trail anchors (lat,lng,lat,lng)
  --areas FILE       JSON array of [lat,lng,lat,lng] pairs, round-robin instead of --area
  --pan              keep planners moving to new tiles after the initial views
  --streams 16       combined account + editor SSE budget for this login (0–20)
  --writes           upload and remove synthetic hikes (use a throwaway login)
  --autosave         save and remove one route per planner (requires --writes and a throwaway login)
  --out PREFIX       report paths PREFIX.json and PREFIX.md (default under .local/)
  --dry-run          print workload only`;

// Read the checked-out app's installation manifest without executing service worker code.
const sw = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const shell = sw.match(/const SHELL=\[([^\]]+)\]/)?.[1].split(',').map(s => s.trim().slice(1,-1));
if (!shell?.includes('/app.js') || shell.some(s => !/^\/[\w./-]*$/.test(s) || s.includes('..') || s.startsWith('//')))
  throw Error('Check the service worker shell manifest.');

function anchors(row) {
  if (!Array.isArray(row) || row.length !== 4 || !row.every(Number.isFinite))
    throw Error('Each area needs four numbers.');
  const [a,b,c,d] = row;
  if (Math.max(Math.abs(a),Math.abs(c)) > 84 || Math.max(Math.abs(b),Math.abs(d)) > 179 ||
      Math.hypot(a-c,b-d) > .04 || Math.hypot(a-c,b-d) < .001)
    throw Error('Supply two nearby trail anchors (0.001–0.04 degrees apart).');
  return [{lat:a,lng:b},{lat:c,lng:d}];
}

export const areaFor = (areas,index) => areas[index%areas.length];

const mix = ['planner','idle','recorder','planner','idle','planner','recorder','planner','idle','planner'];
export function plan(args, env = {}) {
  const {values: v} = parseArgs({args, options: {
    ...Object.fromEntries(['base','bearer','steps','hold','gap','area','areas','streams','out'].map(k => [k,{type:'string'}])),
    writes:{type:'boolean'}, pan:{type:'boolean'}, autosave:{type:'boolean'}, 'dry-run':{type:'boolean'}
  }});
  const dry = !!v['dry-run'];
  if (v.autosave && !v.writes) throw Error('--autosave requires --writes. Use a throwaway login.');
  if (!v.base && !dry) throw Error('Specify --base or --dry-run.');
  const url = new URL(v.base ?? 'https://your-server.example.ts.net:8443');
  if (url.protocol !== 'https:' || url.username || url.password || url.href !== url.origin+'/')
    throw Error('Use an HTTPS origin without credentials, path, query or fragment.');
  const bearer = v.bearer ?? (env.RC_BEARER_ORIGIN && url.origin === env.RC_BEARER_ORIGIN ? env.RC_BEARER : undefined);
  if (bearer && /\s/.test(bearer)) throw Error('Invalid bearer.');
  const steps = (v.steps ?? '1,5,10,25,50,100,200').split(',').map(Number);
  const hold = Number(v.hold ?? 120), streams = Number(v.streams ?? 16);
  const gap = Number(v.gap ?? 2);
  if (!Number.isInteger(gap) || gap < 1 || gap > 60) throw Error('Gap must be 1–60 seconds.');
  if (steps.some((n,i) => !Number.isInteger(n) || n <= (steps[i-1] ?? 0) || n > 500))
    throw Error('Steps must increase within 1–500.');
  if (!Number.isInteger(hold) || hold < 1 || hold > 3600) throw Error('Hold must be 1–3600 seconds.');
  if (!Number.isInteger(streams) || streams < 0 || streams > 20) throw Error('Streams must be 0–20.');
  if (v.area !== undefined && v.areas !== undefined) throw Error('Choose --area or --areas.');
  let rows;
  if (v.areas !== undefined) {
    // JSON parse errors may quote private coordinates.
    try { rows = JSON.parse(readFileSync(v.areas,'utf8')); }
    catch { throw Error('Cannot read --areas as JSON.'); }
    if (!Array.isArray(rows) || !rows.length) throw Error('--areas needs a nonempty array.');
  } else {
    rows = [(v.area ?? '36.4537,-118.1702,36.461,-118.176').split(',').map(x=>x.trim() ? Number(x) : NaN)];
  }
  const areas = rows.map(anchors);
  const counts = {planner:0,idle:0,recorder:0};
  let previous = 0;
  const ramp = steps.map(total => {
    const add = total-previous;
    for (; previous < total; previous++) counts[mix[previous % mix.length]]++;
    return {total,add,...counts};
  });
  // Only workload is logged. Never include credentials, route ids, responses or account names.
  const workload = {
    base:url.origin, auth:bearer ? 'bearer' : 'network', areas:areas.length, hold, streams, writes:!!v.writes, ramp,
    pan:!!v.pan, autosave:!!v.autosave,
    ...(v.writes ? {warning:'Use a throwaway login for synthetic writes.'} : {}),
    gap, start:`1 device every ${gap} s, ${shell.length} shell files once, session, library + activity index, shared items, map and SSE`,
    planner:'lenient snap every 9–15 s, alternate profiles, pan/water, refresh library every 10 edits',
    tiles:v.pan ? 'planners keep panning to new tiles throughout the run' : 'two initial views, up to 54 tiles per device',
    ...(v.autosave ? {saves:'one synthetic route per planner, interactive PUT routes/:id after each snap, verify marker and delete on shutdown'} : {}),
    idle:'visible tab, group invitations every 60 s as for all devices',
    recorder:'local GPS, map checks every 45–75 s, one finish per device with --writes',
    providers:'areas assigned round-robin by device, no flow, weather at most once per 5 min across the run',
    stop:'interactive p95 > 2000 ms or errors > 1% during ramp or hold'
  };
  return {workload, areas, dry, bearer, out:v.out ?? '.local/load-'+Date.now()};
}

function percentile(sorted, p) {
  return sorted[Math.ceil(sorted.length*p)-1] ?? null;
}

// Nearest-rank p95 exceeds the threshold iff more than 5% exceed it.
// Check both the phase and recent traffic so a long good run cannot hide a stall.
export function stopReason({count,errors,interactive,slow}) {
  if (errors*100 > count) return 'errors > 1%';
  // p95 needs enough samples: one cold cache miss among a dozen requests is not a slow server.
  if (interactive >= 40 && slow*20 > interactive) return 'interactive p95 > 2 s';
}

export class Phase {
  constructor(step, stage) {
    this.step = step;
    this.stage = stage;
    this.start = performance.now();
    this.started = new Date().toISOString();
    this.groups = new Map();
    this.count = this.errors = this.interactive = this.slow = this.bytes = this.streamBytes = 0;
    this.recent = [];
    this.actions = [];
    this.latencies = [];
  }
  record(label, status, ms, bytes, action, failed) {
    if (!this.groups.has(label)) this.groups.set(label,{times:[],errors:0,bytes:0,statuses:{}});
    const group = this.groups.get(label);
    group.times.push(ms);
    group.bytes += bytes;
    group.statuses[status] = (group.statuses[status] ?? 0)+1;
    this.bytes += bytes;
    this.count++;
    if (failed) { this.errors++; group.errors++; }
    this.recent.push(failed);
    if (this.recent.length > 100) this.recent.shift();
    if (action) {
      this.latencies.push(ms);
      this.interactive++;
      if (ms > 2000) this.slow++;
      this.actions.push(ms > 2000);
      if (this.actions.length > 100) this.actions.shift();
    }
    return stopReason(this) ?? stopReason({count:this.recent.length, errors:this.recent.filter(Boolean).length,
      interactive:this.actions.length, slow:this.actions.filter(Boolean).length});
  }
  summary(open) {
    const seconds = Math.max(.001,(performance.now()-this.start)/1000);
    const endpoints = {};
    for (const [label,{times,errors,bytes,statuses}] of this.groups) {
      times.sort((a,b)=>a-b);
      endpoints[label] = {count:times.length, errors, errorRate:errors/times.length, rps:times.length/seconds,
        bytes, statuses, p50:percentile(times,.5), p95:percentile(times,.95), p99:percentile(times,.99)};
    }
    const interactiveP95 = percentile(this.latencies.sort((a,b)=>a-b),.95);
    return {users:this.step.total, stage:this.stage, started:this.started, seconds, open, interactiveP95,
      count:this.count, errors:this.errors, errorRate:this.errors/(this.count || 1), rps:this.count/seconds,
      mbps:(this.bytes+this.streamBytes)*8/seconds/1e6, streamBytes:this.streamBytes, endpoints};
  }
}

function markdown({workload:w, phases, result, cleanupFailures}) {
  const lines = ['# Route Crafter load test','',`${w.base} · ${w.auth} · writes ${w.writes ? 'on' : 'off'} · ${result}`,
    `Areas ${w.areas} · continuous pan ${w.pan} · autosave ${w.autosave}`,
    '',`Hold target ${w.hold} s · SSE cap ${w.streams} · cleanup failures ${cleanupFailures.length}`,
    '', 'Times in ms, encoded response bodies in bytes. SSE latency ends at headers. Ramps include startup.'];
  for (const p of phases) {
    lines.push('',`## ${p.users} users · ${p.stage} · ${p.started}`,'',
      `${p.seconds.toFixed(1)} s · ${p.rps.toFixed(2)} req/s · ${p.mbps.toFixed(3)} Mbps · ${p.open} streams · ${p.errors}/${p.count} errors (${(100*p.errorRate).toFixed(2)}%)`,
      '', `Interactive p95 ${p.interactiveP95?.toFixed(1) ?? '—'} ms`,
      '', '| Endpoint | n | p50 | p95 | p99 | Errors % | req/s | Bytes |','|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const [name,e] of Object.entries(p.endpoints))
      lines.push(`| ${name} | ${e.count} | ${e.p50.toFixed(1)} | ${e.p95.toFixed(1)} | ${e.p99.toFixed(1)} | ${(100*e.errorRate).toFixed(2)} | ${e.rps.toFixed(2)} | ${e.bytes} |`);
  }
  return lines.join('\n')+'\n';
}

// Keep the encoded body size (fetch would transparently inflate it). No redirects.
// Only parse documents needed by the next action, never save them in the report.
function transport({workload:w,bearer}, onBytes, onDrop) {
  const agent = new https.Agent({keepAlive:true, maxFreeSockets:32});
  const open = new Set();
  let login;
  async function send(path,{method='GET',body,json,stream,etags}={}) {
    const headers = {'Accept-Encoding':'gzip'};
    if (bearer) headers.Authorization = 'Bearer '+bearer;
    if (login && path.startsWith('/api/')) headers['X-RC-Account'] = login;
    if (stream) headers.Accept = 'text/event-stream';
    if (etags?.has(path)) headers['If-None-Match'] = etags.get(path);
    const payload = body && JSON.stringify(body);
    if (payload) headers['Content-Type'] = 'application/json';
    let bytes = 0, timer;
    try {
      const response = await new Promise((resolve,reject) => {
        const request = https.request(w.base+path,{agent,method,headers},resolve);
        timer = setTimeout(()=>request.destroy(Error('timeout')),15000);
        request.on('error',reject);
        request.end(payload);
      });
      const status = response.statusCode, type = response.headers['content-type'] ?? '';
      if (stream && status === 200 && type.startsWith('text/event-stream')) {
        open.add(response);
        response.on('data',chunk=>onBytes(chunk.length));
        response.on('error',()=>{}); // 'close' covers both EOF and transport failure
        response.on('close',()=>{ if (open.delete(response)) onDrop(stream); });
        response.setTimeout(65000,()=>response.destroy());
        return {status, bytes};
      }
      const chunks = [];
      for await (const chunk of response) {
        bytes += chunk.length;
        if (json) chunks.push(chunk);
      }
      if (status === 304 && etags?.has(path)) return {status,bytes};
      if (status < 200 || status >= 300) return {status, bytes, failed:true};
      if (stream || (path.startsWith('/api/') && type.startsWith('text/html')))
        return {status:'unexpected-content',bytes,failed:true};
      let data;
      if (json) {
        const raw = Buffer.concat(chunks);
        data = JSON.parse(response.headers['content-encoding']==='gzip' ? gunzipSync(raw) : raw);
      }
      if (path === '/api/session') {
        if (!data?.ok || !data.user?.login || (login && login !== data.user.login))
          return {status:'invalid-session',bytes,failed:true};
        login = data.user.login;
      }
      if (response.headers.etag) etags?.set(path,response.headers.etag);
      return {status,bytes,data};
    } catch {
      return {status:'transport-or-decode',bytes,failed:true};
    } finally { clearTimeout(timer); }
  }
  return {send, open, closeStreams() {
    for (const response of open) response.destroy();
    open.clear();
  }, close:()=>agent.destroy()};
}

function recording([a,b], name) {
  const now = Date.now();
  const points = Array.from({length:301},(_,i)=>({
    lat:a.lat+(b.lat-a.lat)*i/300, lng:a.lng+(b.lng-a.lng)*i/300,
    time:new Date(now-(300-i)*3000).toISOString(), altitude:3000+i/10, accuracy:5
  }));
  return {name,points,checkpoints:[],source:'ios',elevationSource:'barometer',
    startedAt:points[0].time,endedAt:points.at(-1).time};
}

// No createId receipt. Existing activity PUTs without baseUpdatedAt cannot overwrite.
// Verify the unique marker before deleting, including after a lost acknowledgement.
export async function upload(area, put, send) {
  const id = 'load-'+randomUUID(), name = 'Synthetic '+randomUUID(), path = '/api/activities/'+id;
  const body = recording(area,name);
  const saved = await put(path,body).catch(()=>null);
  return cleanup(send,{id,name,path},saved?.id === id && saved?.name === name);
}

async function cleanup(send,{id,name,path},confirmed) {
  for (let attempt=0; attempt<3; attempt++) {
    if (attempt) await delay(1000*attempt);
    const check = await send(path,{json:true});
    if (check.status === 404) {
      if (confirmed || attempt === 2) return null;
      continue;
    }
    if (check.failed) continue;
    if (check.data?.id !== id || check.data?.name !== name) return id;
    const removed = await send(path,{method:'DELETE',json:true});
    if (removed.data?.ok) return null;
  }
  return id;
}

// Register cleanup before the first PUT so a lost creation reply cannot orphan a route.
// A create receipt protects an existing route even in the event of an ID collision.
export function plannerRoute(request) {
  const id = 'load-'+randomUUID(), name = 'Synthetic planner '+randomUUID(), path = '/api/routes/'+id;
  const createId = randomUUID();
  let version;
  return {
    async save(snap) {
      const points = snap?.points ?? [];
      const body = {name,points,checkpoints:[],...(version ? {baseUpdatedAt:version} : {createId})};
      if (snap) {
        const {rough,trails,peaks} = snap;
        body.routing = {anchors:[points[0],points.at(-1)],legs:[{mode:'snap',points,rough,trails,peaks}]};
      }
      const saved = await request('PUT routes/:id',path,{method:'PUT',body,json:true,action:true});
      if (saved?.id !== id || saved.name !== name || typeof saved.updatedAt !== 'string' || !saved.updatedAt)
        throw Error('Unconfirmed route save.');
      version = saved.updatedAt;
    },
    cleanup:send=>cleanup(send,{id,name,path},!!version)
  };
}

// Walk a square spiral of adjacent 3x3 views to keep new tiles near the selected area.
export function* tiles({lat,lng},vector,pan) {
  let col=0, row=0, east=1, south=0;
  do {
    for (const z of [14,13]) {
      const n = 2**z, x = Math.floor((lng+180)/360*n)+3*col;
      const y = Math.floor((1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2*n)+3*row;
      for (const dx of [0,1,-1]) for (const dy of [0,1,-1]) {
        if (y+dy<0 || y+dy>=n) continue;
        const key = z+'/'+((x+dx+n)%n)+'/'+(y+dy);
        if (vector) yield ['basemap','/api/basemap/'+key+'.mvt'];
        yield ['trails','/api/trails/'+key+'.mvt'];
        yield ['terrain','/api/terrain-tile/'+key+'.png?v=2'];
      }
    }
    col+=east; row+=south;
    if (col===row || (col>0 && col===1-row) || (col<0 && col===-row)) [east,south]=[-south,east];
  } while (pan);
}

async function device(index, run) {
  const {request, sleep, w, signal} = run;
  const role = mix[index%mix.length], area = areaFor(run.areas,index), [start,end] = area;
  let draft;
  const get = (path,json=false,label=path)=>request('GET '+label,'/api/'+path,{json});
  const post = (path,body,json=false)=>request('POST '+path,'/api/'+path,{method:'POST',body,json});
  const etags = new Map();
  const sync = async () => {
    const [routes] = await Promise.all([
      request('GET routes','/api/routes',{json:true,etags}),
      request('GET activities?index=1','/api/activities?index=1',{etags})
    ]);
    await Promise.all([get('shared-with-me?kind=routes'),get('route-activity'),get('grants')]);
    return Array.isArray(routes) ? routes.filter(r=>/^[\w-]{1,100}$/.test(r.id)) : [];
  };
  const session = await get('session',true);
  if (!session) return run.stop('session check failed');
  const pending = tiles(start,session.vectorBasemap,w.pan && role==='planner');
  const pan = async n => {
    while (n > 0 && !signal.aborted) {
      const batch = [];
      while (batch.length<Math.min(4,n)) {
        const tile = pending.next();
        if (tile.done) break;
        const [kind,path] = tile.value;
        batch.push(request('tile '+kind,path,{action:false}));
      }
      await Promise.all(batch);
      if (batch.length<4) break;
      n-=4;
    }
  };
  for (let i=0; i<shell.length && !signal.aborted; i+=4)
    await Promise.all(shell.slice(i,i+4).map(path=>request('shell',path,{action:false})));
  const [routes] = await Promise.all([sync(),get('markups'),get('live-groups/mine'),get('trails/outline.json')]);
  await Promise.all([get('shared-with-me'),run.stream('me'),pan(12)]);
  const point = new URLSearchParams(start);
  if (role === 'planner') {
    if (routes.length) {
      const id = routes[index%routes.length].id;
      await get('routes/'+id,false,'routes/:id');
      await run.stream('routes/'+id,'routes/:id');
      await get('routes/'+id+'/proposals',false,'routes/:id/proposals');
    }
    const network = await post('network',{points:[start,end],sidewalks:true},true);
    if (!network || network.stale) return run.stop('walking area unavailable or stale');
    if (w.autosave && !signal.aborted) {
      draft = plannerRoute(request);
      run.drafts.push(draft);
      await draft.save();
    }
    await post('water',{lines:[[start]]});
    const bounds = new URLSearchParams({west:start.lng-.01,east:start.lng+.01,south:start.lat-.01,
      north:start.lat+.01,zoom:14,sources:'ridb,usgs'});
    await get('water-sources?'+bounds,false,'water-sources');
  }
  if (role !== 'idle') await run.weather(start);
  if (signal.aborted) return;

  run.background(async()=>{
    while (await sleep(60000)) await get('live-groups/mine');
  });
  if (role === 'idle') return;
  run.background(async()=>{
    let edit = 0;
    while (await sleep(role==='planner' ? 9000+Math.random()*6000 : 45000+Math.random()*30000)) {
      edit++;
      if (role === 'recorder') {
        await get('elevation-point?'+point,false,'elevation-point');
        await pan(3);
        if (w.writes && edit === 1 && await get('session',true) && !signal.aborted) await run.finish(area);
        continue;
      }
      // Small drags avoid the client's exact-leg cache while reusing the same map area.
      const to = {...end, lat:end.lat+(Math.random()-.5)*.0002};
      const route = await post('snap',{start,end:to,lenient:true},true);
      if (route?.stale) return run.stop('stale walking area');
      if (draft && !signal.aborted) {
        if (!(route?.points?.length >= 2)) return run.stop('cannot save an unsnapped edit');
        await draft.save(route);
      }
      if (route?.points?.length >= 2 && edit%2 === 1) {
        await post('elevation',{points:route.points});
        if (edit%4 === 1) await post('water-along',{points:route.points,sources:'ridb,usgs'});
      }
      if (edit%2 === 0) await pan(3);
      if (edit%10 === 0) await sync();
    }
  });
}

async function runTest(options) {
  const {workload:w,out} = options;
  const report = {workload:w, phases:[], result:'running', cleanupFailures:[]};
  const control = new AbortController(), {signal} = control;
  const stop = reason => {
    if (report.result === 'running') {
      report.result = reason;
      control.abort();
    }
  };
  const interrupt = ()=>stop('interrupted');
  const sleep = ms=>delay(ms,null,{signal}).then(()=>true,()=>false);
  const tasks = [];
  let phase, streams = 0, forecastAt = -Infinity;
  const guard = (label,...sample) => {
    const reason = phase.record(label,...sample);
    if (reason) stop(reason+' at '+label);
  };
  const client = transport(options,n=>phase.streamBytes+=n,label=>guard(label+' drop','closed',0,0,false,true));
  const pending = new Set();
  // Include unfinished actions conservatively. A stalled server may send no
  // completions for the latency guard to see while more devices are arriving.
  const watchdog = setInterval(()=>{
    if (!pending.size) return;
    const now = performance.now();
    const overdue = [...pending].filter(r=>now-r.start > 2000).length;
    if (overdue && phase.interactive+pending.size >= 40 && (phase.slow+overdue)*20 > phase.interactive+pending.size)
      stop('interactive p95 > 2 s including pending requests');
  },250);
  async function request(label,path,opts={}) {
    if (signal.aborted) return;
    const action = opts.action ?? true;
    const sample = {start:performance.now()};
    if (action) pending.add(sample);
    const {status,bytes,data,failed} = await client.send(path,opts);
    pending.delete(sample);
    guard(label,status,performance.now()-sample.start,bytes,action,!!failed);
    if ([401,403,429,'invalid-session'].includes(status)) stop('refused at '+label);
    return data;
  }
  const run = {
    w, areas:options.areas, drafts:[], signal, stop, request, sleep,
    background(fn) { tasks.push(fn().catch(()=>stop('device failed'))); },
    stream(path,label=path) {
      if (streams >= w.streams) return;
      streams++;
      return request('SSE '+label,'/api/'+path+'/live?client='+randomUUID(),{stream:'SSE '+label,action:false});
    },
    weather({lat,lng}) {
      if (performance.now()-forecastAt < 300000) return;
      forecastAt = performance.now();
      // The weather service's own time is not the server's: recorded, not judged.
      return request('GET weather',`/api/weather?lat=${lat.toFixed(3)}&lng=${lng.toFixed(3)}`,{action:false});
    },
    async finish(area) {
      const left = await upload(area,(path,body)=>request('PUT activities/:id',path,{method:'PUT',body,json:true}),client.send);
      if (left) {
        report.cleanupFailures.push(left);
        stop('could not confirm recording cleanup');
      }
    }
  };
  function save() {
    writeFileSync(out+'.json',JSON.stringify(report,null,2)+'\n');
    writeFileSync(out+'.md',markdown(report));
  }
  function endPhase() {
    const p = phase.summary(client.open.size);
    report.phases.push(p);
    console.log(`${p.started} ${p.users} ${p.stage} · ${p.rps.toFixed(2)} req/s · ${p.open} SSE · ${p.errors} errors`);
  }
  watchdog.unref();
  mkdirSync(dirname(out),{recursive:true});
  save();
  process.on('SIGINT',interrupt);
  process.on('SIGTERM',interrupt);
  try {
    for (const step of w.ramp) {
      phase = new Phase(step,'ramp');
      const starting = [];
      for (let i=step.total-step.add; i<step.total && !signal.aborted; i++) {
        starting.push(device(i,run).catch(()=>stop('startup failed')));
        if (i+1 < step.total) await sleep(w.gap*1000);
      }
      await Promise.all(starting);
      if (signal.aborted) break;
      endPhase();
      phase = new Phase(step,'hold');
      if (!await sleep(w.hold*1000) || step === w.ramp.at(-1)) break;
      endPhase();
      save();
    }
  } finally {
    clearInterval(watchdog);
    if (!signal.aborted) control.abort();
    // Stop new work immediately. Drain pending requests and cleanup before closing sockets.
    await Promise.allSettled(tasks);
    endPhase();
    // Close editors before deleting drafts. Keep cleanup outside the timed phases and bound its concurrency.
    client.closeStreams();
    for (let i=0; i<run.drafts.length; i+=4) {
      const left = await Promise.all(run.drafts.slice(i,i+4).map(draft=>draft.cleanup(client.send)));
      report.cleanupFailures.push(...left.filter(Boolean));
    }
    if (report.result === 'running') report.result = report.cleanupFailures.length ? 'could not confirm route cleanup' : 'completed';
    client.close();
    process.off('SIGINT',interrupt);
    process.off('SIGTERM',interrupt);
    save();
    console.log(report.result, out+'.json', out+'.md');
    if (report.result !== 'completed') process.exitCode = 1;
  }
}

if (import.meta.main) {
  try {
    if (process.argv.slice(2).includes('--help')) console.log(usage);
    else {
      const options = plan(process.argv.slice(2),process.env);
      console.log(JSON.stringify(options.workload,null,2));
      if (!options.dry) await runTest(options);
    }
  } catch (error) {
    // CLI parser errors can echo unrecognised arguments, including a pasted credential.
    console.error(error.code ? error.code : error.message);
    process.exitCode = 1;
  }
}
