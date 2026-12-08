// Playback of a recorded track: a marker retraces the hike at its real pace (or faster), with a speed slider and a
// scrubber. Paused time is skipped: the marker jumps across a pause (a drive, a lunch stop on Pause) instead of
// waiting. The timeline maths is pure (relative imports) so Node tests can run it.
import {WalkedTrack} from './geo.js';

/** Use the workout clock and walked-distance anchors. Hold the marker between the
 * last fix and Pause, then jump to the next walked segment at Resume. */
export function playbackTimeline(points,pauses=[],startedAt=points[0]?.time,endedAt=points.at(-1)?.time){
  const start=Date.parse(startedAt),end=Date.parse(endedAt),track=new WalkedTrack();
  const spans=(pauses||[]).map(p=>[Math.max(start,Date.parse(p.from)),Math.min(end,Date.parse(p.to??endedAt))])
    .filter(([a,b])=>b>a).sort((a,b)=>a[0]-b[0]);
  const times=[],dist=[],frames=[];
  let span=0,paused=0,lastTime=start,jump;
  for(const [index,point] of points.entries()){
    const wall=Math.max(lastTime,Math.min(end,Date.parse(point.time)));
    lastTime=wall;
    while(span<spans.length&&wall>=spans[span][1]){
      const [from,to]=spans[span++];
      jump=from-start-paused;
      if(frames.length)frames.push({...frames.at(-1),time:jump});
      paused+=to-from;track.resume();
    }
    const inside=span<spans.length&&wall>spans[span][0];
    const time=(inside?spans[span][0]:wall)-start-paused;
    times.push(time);
    if(!inside){
      if(jump!==undefined){
        frames.push({time:jump,index,distance:track.distance});jump=undefined;
      }
      track.add(point);
      frames.push({time,index,distance:track.distance});
    }
    dist.push(track.distance);
  }
  const total=Math.max(0,end-start-spans.reduce((sum,[from,to])=>sum+to-from,0));
  return {times,dist,frames,total,length:track.distance};
}
export const playable=points=>points.length>1&&points.every(p=>Number.isFinite(Date.parse(p.time)));

// Position at moving time t: interpolated between the two points around it.
export function positionAt(points,line,t){
  const frames=line.frames;
  if(!frames.length)return {...pick(points[0]),index:0,distance:0};
  const at=frame=>({...pick(points[frame.index]),index:frame.index,distance:frame.distance});
  if(t<=frames[0].time)return at(frames[0]);
  if(t>=frames.at(-1).time)return at(frames.at(-1));
  let lo=0,hi=frames.length-1;
  while(hi-lo>1){const mid=(lo+hi)>>1;if(frames[mid].time<=t)lo=mid;else hi=mid;}
  const left=frames[lo],right=frames[hi],a=points[left.index],b=points[right.index];
  const f=(t-left.time)/(right.time-left.time);
  return {lat:a.lat+(b.lat-a.lat)*f,lng:a.lng+(b.lng-a.lng)*f,altitude:Number.isFinite(a.altitude)&&Number.isFinite(b.altitude)?a.altitude+(b.altitude-a.altitude)*f:a.altitude,index:left.index,distance:left.distance+(right.distance-left.distance)*f};
}
const pick=p=>({lat:p.lat,lng:p.lng,altitude:p.altitude});

// Speeds on the slider: real time up to 10 minutes of hike per second.
export const SPEEDS=[1,2,5,10,30,60,120,300,600];
export const clock=ms=>{const s=Math.max(0,Math.round(ms/1000)),h=Math.floor(s/3600),m=Math.floor(s%3600/60),r=s%60;return h?`${h}:${String(m).padStart(2,'0')}:${String(r).padStart(2,'0')}`:`${m}:${String(r).padStart(2,'0')}`;};
