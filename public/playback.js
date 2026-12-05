// Playback of a recorded track: a marker retraces the hike at its real pace (or faster), with a speed slider and a
// scrubber. Paused time is skipped: the marker jumps across a pause (a drive, a lunch stop on Pause) instead of
// waiting. The timeline maths is pure (relative imports) so Node tests can run it.
import {distance,trackSegments,inPause} from './geo.js';

// Moving time (ms) at each point, and distance (m) along the track. Steps across a pause add no time or distance;
// a timestamp that goes backwards (GPS glitch) adds no time.
export function playbackTimeline(points,pauses){
  // Fixes logged inside a pause are passed over at once: they add neither time nor distance.
  const segs=trackSegments(points,pauses),inside=inPause(pauses),times=[],dist=[];let t=0,d=0,i=0;
  for(const seg of segs)seg.forEach((p,j)=>{
    if(i>0&&j>0&&!inside(Date.parse(p.time))){const a=points[i-1],dt=Date.parse(p.time)-Date.parse(a.time);t+=Number.isFinite(dt)&&dt>0?dt:0;d+=distance([a,p]);}
    times.push(t);dist.push(d);i++;});
  return {times,dist,total:t,length:d};
}
export const playable=points=>points.length>1&&points.every(p=>Number.isFinite(Date.parse(p.time)));

// Position at moving time t: interpolated between the two points around it.
export function positionAt(points,line,t){
  const {times,dist}=line,n=points.length;if(t<=0)return {...pick(points[0]),index:0,distance:0};if(t>=line.total)return {...pick(points[n-1]),index:n-1,distance:line.length};
  let lo=0,hi=n-1;while(hi-lo>1){const mid=(lo+hi)>>1;if(times[mid]<=t)lo=mid;else hi=mid;}
  const span=times[hi]-times[lo],f=span>0?(t-times[lo])/span:0,a=points[lo],b=points[hi];
  return {lat:a.lat+(b.lat-a.lat)*f,lng:a.lng+(b.lng-a.lng)*f,altitude:Number.isFinite(a.altitude)&&Number.isFinite(b.altitude)?a.altitude+(b.altitude-a.altitude)*f:a.altitude,index:lo,distance:dist[lo]+(dist[hi]-dist[lo])*f};
}
const pick=p=>({lat:p.lat,lng:p.lng,altitude:p.altitude});

// Speeds on the slider: real time up to 10 minutes of hike per second.
export const SPEEDS=[1,2,5,10,30,60,120,300,600];
export const clock=ms=>{const s=Math.max(0,Math.round(ms/1000)),h=Math.floor(s/3600),m=Math.floor(s%3600/60),r=s%60;return h?`${h}:${String(m).padStart(2,'0')}:${String(r).padStart(2,'0')}`:`${m}:${String(r).padStart(2,'0')}`;};
