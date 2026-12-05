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
