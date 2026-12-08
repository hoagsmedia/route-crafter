// Regression tests for calculation defects found in an audit (distance, time and elevation), now fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
globalThis.window??={dispatchEvent(){},addEventListener(){}};globalThis.localStorage??={getItem(){return null},setItem(){},removeItem(){}};globalThis.CustomEvent??=class{constructor(t){this.type=t}};
const geo=await import('../public/geo.js'),units=await import('../public/units.js'),{Terrain}=await import('../lib/terrain.mjs');
const iso=s=>new Date(Date.UTC(2026,5,1,8)+s*1000).toISOString();
const kx=111194.93*Math.cos(45*Math.PI/180),ky=111194.93;
const mock=f=>{const t=Object.create(Terrain.prototype);t.sample=async p=>({value:f(p),lidar:false});return t;};
// Hike: 1 km east at 1000 m; Pause; a watch keeps logging a 5 km drive north up to 1500 m; Resume; 1 km east at 1500 m.
function pausedDrive(){const pts=[];let s=0;
  for(let i=0;i<=100;i++)pts.push({lat:45,lng:-120+i*10/kx,altitude:1000,time:iso(s+=10)});const from=iso(s+1);
  for(let i=1;i<=50;i++)pts.push({lat:45+i*100/ky,lng:-120+1000/kx,altitude:1000+i*10,time:iso(s+=10)});const to=iso(s+1);
  for(let i=1;i<=100;i++)pts.push({lat:45+5000/ky,lng:-120+(1000+i*10)/kx,altitude:1500,time:iso(s+=10)});
  return {elevationSource:'barometer',points:pts,pauses:[{from,to}],startedAt:pts[0].time,endedAt:pts.at(-1).time};}
test('D1 hike profile leaves out fixes logged during a pause (Climb tile, chart axis)',async()=>{
  const item=pausedDrive(),p=geo.recordedProfile(item);
  assert.ok(Math.abs(p.samples.at(-1).distance-geo.trackDistance(item.points,item.pauses))<1);
  assert.ok(p.gain<10,`gain ${p.gain}`); // today 485
});
test('D2 live recording climb equals saved climb (no climb across a pause)',()=>{
  const item=pausedDrive(),fixes=item.points.filter(p=>!geo.inPause(item.pauses)(Date.parse(p.time))); // the browser logs nothing while paused
  const live=new geo.WalkedTrack();
  for(const segment of geo.walkedSegments(fixes,item.pauses)){
    live.resume();for(const fix of segment)live.add(fix);
  }
  assert.equal(live.gain,0);
  assert.equal(live.gain,geo.activityStats(item).climb);
  assert.equal(live.distance,geo.trackDistance(item.points,item.pauses));
});
test('D3 save dialog moving time never reads "1 h 60 min" (app.js:1782; use formatMinutes)',()=>{
  assert.deepEqual([3590,7170,7199].map(s=>units.formatMinutes(s/60)),['1 h 00 min','2 h 00 min','2 h 00 min']);
});
test('D4 High point is the summit, not the highest 50–240 m sample',async()=>{
  const L=60000,peak=125.5*L/249,line=[];for(let x=0;x<=L;x+=10)line.push({lat:45,lng:-120+x/kx});
  const p=await mock(p=>2000-0.3*Math.abs((p.lng+120)*kx-peak)).profile(line);
  assert.ok(p.max>=1995,`max ${p.max}`); // today 1963.9
});
test('D5 climb of a long route does not depend on its length (sampling step)',async()=>{
  const f=p=>{const x=(p.lng+120)*kx;return 1000+20*Math.sin(2*Math.PI*x/1000)+8*Math.sin(2*Math.PI*x/370);};
  const L=60000,line=[];for(let x=0;x<=L;x+=10)line.push({lat:45,lng:-120+x/kx});
  const dense=[];for(let x=0;x<=L;x++)dense.push(f({lng:-120+x/kx}));
  const p=await mock(f).profile(line),ref=geo.climb(dense).gain;
  assert.ok(Math.abs(p.gain-ref)/ref<0.05,`gain ${p.gain} vs ${ref}`); // today 2342 vs 2846 (−18 %)
});
test('D6 stationary GPS jitter adds no distance',()=>{
  let seed=3;const rnd=()=>(seed=(seed*16807)%2147483647)/2147483647,g=()=>Math.sqrt(-2*Math.log(rnd()))*Math.cos(2*Math.PI*rnd());
  const ar=n=>{const a=[];let e=3*g();for(let i=0;i<n;i++){e=.97*e+Math.sqrt(1-.97**2)*3*g();a.push(e);}return a;};
  const ex=ar(1800),ey=ar(1800),pts=ex.map((x,i)=>({lat:45+ey[i]/ky,lng:-120+x/kx,time:iso(i)}));
  assert.ok(geo.trackDistance(pts)<100,`30 min standing still: ${geo.trackDistance(pts)} m`); // today 1661 m
});
test('D7 detail chart axis equals the Distance tile for a >5,000-fix track',()=>{
  const pts=[];for(let i=0;i<14400;i++)pts.push({lat:45+(i*1.2+(i%2?1.5:-1.5))/ky,lng:-120,time:iso(i)});// 4 h, 1.5 m zigzag
  const tile=geo.trackDistance(pts),axis=geo.recordedProfile({elevationSource:"barometer",points:pts.map(p=>({...p,altitude:100}))}).samples.at(-1).distance;
  assert.ok(Math.abs(axis-tile)/tile<0.01,`axis ${axis} vs tile ${tile}`);
});
test('D8 pausedMs/activityStats survive an open pause',()=>{
  const s=geo.activityStats({startedAt:iso(0),endedAt:iso(3600),points:[],pauses:[{from:iso(600)}],distance:0});
  assert.equal(s.movingSeconds,600);
});
test('D9 distance shows one decimal from 10 units up (9.996 mi -> "10.0 mi")',()=>{
  units.setUnits('imperial');assert.equal(units.formatDistance(9.996*1609.344),'10.0 mi');
  units.setUnits('metric');assert.equal(units.formatDistance(9995),'10.0 km');
});
