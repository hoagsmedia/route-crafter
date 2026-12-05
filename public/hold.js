// Press and hold (the iPhone's Haptic Touch): `fn` runs after `ms` with the finger still and down. A right-click does the
// same on a computer. The tap that ends a hold must not also act on the map, so callers check heldRecently().
let held=false;
// A hold can last longer than any timeout. The next pointer gesture always starts clean.
document.addEventListener('pointerdown',()=>{held=false;},true);
// MapLibre may handle pointerup first. Consume the native click as well, then release the guard.
document.addEventListener('click',e=>{if(held&&e.detail!==0){held=false;e.stopImmediatePropagation();e.preventDefault();}},true);
export const heldRecently=()=>held;
export const suppressHoldClick=()=>{held=true;};
export function haptic(){try{window.webkit?.messageHandlers?.routecrafter?.postMessage({type:'haptic'});}catch{}navigator.vibrate?.(12);}
export function onHold(el,fn,ms=500){
  let timer,x,y;const cancel=()=>clearTimeout(timer);
  const fire=e=>{if(heldRecently())return;held=true;haptic();fn(e);};
  el.addEventListener('pointerdown',e=>{if(e.button>0)return;cancel();x=e.clientX;y=e.clientY;timer=setTimeout(()=>fire(e),ms);});
  el.addEventListener('pointermove',e=>{if(Math.hypot(e.clientX-x,e.clientY-y)>8)cancel();});
  for(const t of ['pointerup','pointercancel','pointerleave'])el.addEventListener(t,cancel);
  el.addEventListener('contextmenu',e=>{e.preventDefault();e.stopPropagation();cancel();fire(e);});
}
