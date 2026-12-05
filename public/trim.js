// Trimming a recorded track: keep the points between two indices. This removes the drive to the trailhead or a
// recording left running afterwards. Pure (relative imports, no DOM) so Node tests can run it.
import {trackDistance,clipPauses} from './geo.js';

// The activity as it will be saved after keeping points from..to (inclusive). Start and end times come from the kept
// points when they have timestamps. Otherwise the original times stay, because none can be derived. trimmedAt marks
// the activity so a later re-upload of the untrimmed recording (an iPhone retry, a Health re-import) cannot undo it.
export function trimRange(item,from,to){
  const last=item.points.length-1;
  if(!Number.isInteger(from)||!Number.isInteger(to)||from<0||to>last||to-from<1)
    return {from,to,reason:'Keep at least two points of the hike.'};
  for(const r of item.assumed||[]){if(from>r.from&&from<r.to)from=r.to;if(to>r.from&&to<r.to)to=r.from;}
  const reason=to-from<1?'Keep at least two recorded points of the hike.':
    from===0&&to===last?'Move an endpoint to remove part of the hike.':'';
  return {from,to,reason};
}
export function trimActivity(item,first,last,now=new Date()){
  const {from,to,reason}=trimRange(item,first,last);if(reason)throw Error(reason);
  const points=item.points.slice(from,to+1);
  const startedAt=points[0].time||item.startedAt,endedAt=points.at(-1).time||item.endedAt;
  const end=Date.parse(endedAt)<Date.parse(startedAt)?startedAt:endedAt,pauses=clipPauses(item.pauses,startedAt,end);
  // Assumed (filled-in) stretches keep their place on the kept points; a stretch cut to under two points goes.
  const assumed=(item.assumed||[]).map(r=>({...r,from:Math.max(r.from,from)-from,to:Math.min(r.to,to)-from})).filter(r=>r.to>r.from);
  const {pauses:_,assumed:_a,...rest}=item;
  return {...rest,points,startedAt,endedAt:end,...(pauses.length?{pauses}:{}),...(assumed.length?{assumed}:{}),distance:trackDistance(points,pauses),trimmedAt:now.toISOString()};
}
