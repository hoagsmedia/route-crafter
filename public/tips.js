import {say} from './device.js';

// Tips are optional (Settings › Tips, on unless turned off) and appear only when something you try does nothing: the
// same fruitless action twice within a few seconds. Each tip shows at most once per visit. Messages that report what
// happened (saved, paused, errors) are not tips and always show.
const KEY='route-crafter-tips',shown=new Set(),tries=new Map();
export const tipsOn=()=>{try{return localStorage.getItem(KEY)!=='off';}catch{return true;}};
export const setTips=on=>{try{localStorage.setItem(KEY,on?'on':'off');}catch{}};
// Call each time an action had no effect.
export function stuck(id,text,toast){
  if(!tipsOn()||shown.has(id))return;
  const now=Date.now(),recent=(tries.get(id)||[]).filter(t=>now-t<6000);recent.push(now);tries.set(id,recent);
  if(recent.length>=2){shown.add(id);tries.delete(id);toast(text);}
}

// Remember a completed introduction even if browser storage is temporarily unavailable.
export function firstTimeTip(id){
  const key='route-crafter-tip-'+id;
  let seen=false;
  try{seen=localStorage.getItem(key)==='1';}catch{}
  return {
    available:()=>!seen&&tipsOn(),
    finish(){if(seen)return;seen=true;try{localStorage.setItem(key,'1');}catch{}}
  };
}

export function plannerHints(intro,firstPoint,dismiss){
  const tip=firstTimeTip('create-route');
  dismiss.onclick=()=>{tip.finish();intro.hidden=true;};
  return ({page,editing,pointCount,savedCount,libraryLoaded,mode})=>{
    if(editing||pointCount||savedCount)tip.finish();
    intro.hidden=!libraryLoaded||!!page||!tip.available();
    firstPoint.hidden=!editing||pointCount>0||mode==='checkpoint';
    if(!firstPoint.hidden)firstPoint.textContent=mode==='trace'?'Drag to trace your first segment':say('Tap the map to add your first point');
  };
}
