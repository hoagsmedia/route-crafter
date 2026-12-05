import {serverFetch} from './reachability.js';
// Route steepness: the open route's line coloured by grade, from the same elevation profile the app samples
// elsewhere (lidar where surveyed). Both maps read the coloured runs; they refresh shortly after the route stops
// changing, and only while "Color route by steepness" is on. Relative imports so Node tests can run the maths.
import {keyOf,distance,decimate} from './geo.js';

// Absolute grade bands (%): steep descents are as hard on legs and footing as steep climbs.
export const BANDS=[
  {max:5,color:'#2e9e5b',label:'under 5%',short:'<5%'},{max:10,color:'#9cc23a',label:'5–10%',short:'5–10'},{max:15,color:'#f2c230',label:'10–15%',short:'10–15'},
  {max:20,color:'#ef8a2e',label:'15–20%',short:'15–20'},{max:30,color:'#d6402b',label:'20–30%',short:'20–30'},{max:Infinity,color:'#7a1f5c',label:'30% and steeper',short:'30%+'}];
export const bandOf=grade=>BANDS.findIndex(b=>Math.abs(grade)<b.max);

// Profile samples ({distance, altitude}, every ~50 m or more) become grades over each sample interval. The route's own
// points are then split at the interval boundaries and grouped into runs of one band, so the coloured line keeps
// the route's exact shape (switchbacks included) rather than cutting between samples.
export function gradeRuns(points,samples){
  if(points.length<2||!samples||samples.length<2)return [];
  const cum=[0];for(let i=1;i<points.length;i++)cum.push(cum[i-1]+distance([points[i-1],points[i]]));
  // The profile was measured on a thinned copy of the route; scale its distances to the full route's length.
  const k=cum.at(-1)/(samples.at(-1).distance||1),grades=[];
  for(let i=1;i<samples.length;i++){const run=samples[i].distance-samples[i-1].distance;grades.push({to:samples[i].distance*k,band:bandOf(run>0?(samples[i].altitude-samples[i-1].altitude)/run*100:0)});}
  const runs=[],add=(a,b,band)=>{const last=runs.at(-1);if(last&&last.band===band)last.points.push(b);else runs.push({band,color:BANDS[band].color,points:[a,b]});};
  let j=0;
  for(let i=1;i<points.length;i++){const a=cum[i-1],b=cum[i],P=points[i-1],Q=points[i];let from=P,done=false;
    while(j<grades.length-1&&grades[j].to<b){const t=b>a?(grades[j].to-a)/(b-a):0;
      // A boundary at the very end of this segment: the whole rest of it belongs to the interval ending there.
      if(t>=1-1e-6){add(from,Q,grades[j].band);j++;done=true;break;}
      if(t>1e-6){const cut={lat:P.lat+(Q.lat-P.lat)*t,lng:P.lng+(Q.lng-P.lng)*t};add(from,cut,grades[j].band);from=cut;}j++;}
    if(!done)add(from,Q,grades[j].band);}
  return runs;
}

const KEY='route-steepness';
let state={key:'',runs:null},timer=null,seq=0;
export function steepnessOn(){try{return localStorage.getItem(KEY)==='1';}catch{return false;}}
export function setSteepness(on){try{localStorage.setItem(KEY,on?'1':'0');}catch{}clearTimeout(timer);seq++;state={key:'',runs:null};window.dispatchEvent(new CustomEvent('steepnesschange'));}
export const steepnessFor=points=>steepnessOn()&&points.length>1&&state.key===keyOf(points)?state.runs:null;
export function refreshSteepness(points){
  if(!steepnessOn()||points.length<2)return;
  const key=keyOf(points);if(key===state.key&&(!state.retryAt||Date.now()<state.retryAt))return;
  clearTimeout(timer);const mine=++seq;state={key,runs:null};
  timer=setTimeout(async()=>{
    try{const r=await serverFetch('/api/elevation',{method:'POST',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout?.(30000),body:JSON.stringify({points:decimate(points)})});
      if(!r.ok)throw Error();const value=await r.json();if(mine!==seq)return;
      state={key,runs:gradeRuns(points,value.samples)};
    }catch{if(mine!==seq)return;state={key,runs:[],retryAt:Date.now()+30000};}
    window.dispatchEvent(new CustomEvent('steepnesschange'));
  },1200);
}
