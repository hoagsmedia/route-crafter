import {test} from 'node:test';
import assert from 'node:assert/strict';
import SunCalc from 'suncalc';
import tzLookup from '@photostructure/tz-lookup';
import {sunPosition,daylight} from '../public/sun-position.js';
import {sunDay,dayScale,trackColor} from '../public/sun-dial.js';
import {palette,gridsFor,invert} from '../public/sunlight.js';
const RAD=Math.PI/180;

test('the sun stands where SunCalc says, all year and on both hemispheres',()=>{
  for(const [lat,lng] of [[36.5785,-118.2923],[46.85,-121.76],[-33.9,18.4],[64.1,-21.9]])
    for(let t=Date.UTC(2026,0,1);t<Date.UTC(2027,0,1);t+=864e5*17.3){
      const ours=sunPosition(t,lat,lng),theirs=SunCalc.getPosition(new Date(t),lat,lng);
      assert.ok(Math.abs(ours.elevation-theirs.altitude/RAD)<.01);
      const turn=Math.abs(ours.azimuth-(theirs.azimuth/RAD+180))%360;assert.ok(Math.min(turn,360-turn)<.05);
    }
});

test('the slider covers the hike’s own day, in the local time of the place',()=>{
  // 5 AM on Dec 21 at San Gorgonio; the browser asking may be anywhere.
  const day=sunDay('2026-12-21T13:00:00Z',34.099,-116.825,0,tzLookup),clock=t=>new Date(t).toLocaleString('en-US',{timeZone:day.zone,month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
  assert.equal(day.zone,'America/Los_Angeles');
  assert.match(clock(day.from),/^Dec 21, 6:2\d AM$/);assert.match(clock(day.to),/^Dec 21, 5:0\d PM$/);assert.match(clock(day.noon),/^Dec 21, 11:4\d AM$/);
  // A late-evening start keeps its local date, not the next one in UTC; with no hike date it is today.
  assert.match(clock(sunDay('2026-07-05T05:30:00Z',34.099,-116.825,0,tzLookup).noon),/^Jul 4,/);
  assert.equal(sunDay(null,34.1,-116.8,Date.parse('2026-12-23T20:00:00Z'),tzLookup).planned,null);
  // No sunrise at all: the whole day.
  const polar=daylight(Date.UTC(2026,11,21,12),78.2,15.6);assert.equal(polar.to-polar.from,864e5);
});

test('slider positions and times match both ways, with more room for dawn and dusk',()=>{
  const day=daylight(Date.UTC(2026,11,21,20),36.58,-118.29),s=dayScale(day,36.58,-118.29);
  assert.equal(s.time(0),day.from);assert.ok(Math.abs(s.time(1)-day.to)<1);
  let last=-1;for(let p=0;p<=1;p+=.05){const t=s.time(p);assert.ok(t>last);last=t;assert.ok(Math.abs(s.position(t)-p)<1e-6);}
  const pace=p=>s.time(p+.01)-s.time(p);assert.ok(pace(.5)>pace(.05)*2);
});

test('light and slider colours run smoothly from dawn to midday',()=>{
  assert.equal(trackColor(-20),'rgb(85,99,168)');assert.equal(trackColor(60),'rgb(169,211,239)');
  for(let e=-10;e<70;e+=.5){const a=palette(e),b=palette(e+.5);
    for(const k of Object.keys(a).filter(k=>k!=='at'))for(const [i,v] of [a[k]].flat().entries()){assert.ok(Number.isFinite(v));assert.ok(Math.abs([b[k]].flat()[i]-v)<.08);}}
});

test('elevation grids surround the place, each four times wider, inside the world',()=>{
  const mx=(-118.29+180)/360,my=.39;
  const g=gridsFor(mx,my,13);assert.deepEqual(g.map(s=>s.z),[9,11,13]);
  for(const s of g){const n=2**s.z;assert.ok(mx*n-s.x>=1&&mx*n-s.x<=3&&my*n-s.y>=1&&my*n-s.y<=3);}
  assert.equal(gridsFor(mx,.0001,13)[2].y,0);assert.equal(gridsFor(mx,my,18.5,1)[2].z,15);
});

test('matrix inverse',()=>{
  const m=[2,0,0,1,0,3,1,0,1,0,4,0,5,6,7,1],i=invert(m);
  for(let r=0;r<4;r++)for(let c=0;c<4;c++){let v=0;for(let k=0;k<4;k++)v+=m[k*4+r]*i[c*4+k];assert.ok(Math.abs(v-(r===c))<1e-12);}
  assert.equal(invert(new Array(16).fill(0)),null);
});
