import {haptic,suppressHoldClick} from './hold.js';

const apple=/Mac|iPhone|iPad|iPod/.test(navigator.platform);
export const orbitKey=apple?'⌘':'Ctrl';
export const orbitModifier=e=>!!(e?.metaKey||(!apple&&e?.ctrlKey));

// Two-finger swipes: both fingers moving the same way, about the same distance apart (a pinch changes that distance,
// a twist turns the line between the fingers). A swipe up or down calls onVertical once, after a deliberate 60 px.
// A swipe left or right calls onRotate with each move's horizontal step and keeps the map from panning meanwhile.
export function twoFingerSwipe(el,{onVertical,onRotate}){
  let start=null,mode=null,last=0;
  const pts=e=>[...e.touches].slice(0,2).map(t=>({x:t.clientX,y:t.clientY}));
  const gap=p=>Math.hypot(p[0].x-p[1].x,p[0].y-p[1].y);
  el.addEventListener('touchstart',e=>{if(e.touches.length===2){start=pts(e);mode=null;}else if(e.touches.length>2)start=null;},{capture:true,passive:true});
  el.addEventListener('touchmove',e=>{
    if(!start||e.touches.length!==2)return;
    const now=pts(e),d=now.map((p,i)=>({x:p.x-start[i].x,y:p.y-start[i].y}));
    if(mode==='rotate'){e.stopPropagation();const x=(d[0].x+d[1].x)/2;onRotate(x-last);last=x;return;}
    if(mode)return;
    // A pinch or twist belongs to MapLibre's zoom for the rest of this touch.
    if(Math.abs(gap(now)-gap(start))>40){mode='other';return;}
    const same=(a,b)=>Math.sign(a)===Math.sign(b);
    const vy=Math.min(Math.abs(d[0].y),Math.abs(d[1].y)),vx=Math.min(Math.abs(d[0].x),Math.abs(d[1].x));
    if(vx>18&&same(d[0].x,d[1].x)&&vx>2*Math.max(Math.abs(d[0].y),Math.abs(d[1].y))){mode='rotate';last=(d[0].x+d[1].x)/2;e.stopPropagation();return;}
    if(vy>60&&same(d[0].y,d[1].y)&&vy>2*Math.max(Math.abs(d[0].x),Math.abs(d[1].x))){mode='vertical';onVertical(d[0].y<0?'up':'down');}
  },{capture:true,passive:true});
  const end=e=>{if(e.touches.length<2)start=null;};
  el.addEventListener('touchend',end,{capture:true,passive:true});el.addEventListener('touchcancel',end,{capture:true,passive:true});
}

// Drawing points use native mouse dragging. Bookmarks wait for a hold from every pointer.
let holding=false;
export function holdToMove(el,setDraggable,lift,{onTap}={}){
  let quiet=false,cancel=null;
  el.addEventListener('click',e=>{if(quiet&&e.detail!==0){e.stopImmediatePropagation();e.preventDefault();}},true);
  el.addEventListener('pointerdown',e=>{
    const needsHold=!!onTap||e.pointerType==='touch';setDraggable?.(!needsHold);
    if(holding||!e.isPrimary||e.button!==0)return;
    quiet=false;if(!needsHold)return;holding=true;
    const {pointerId,clientX,clientY}=e,events=new AbortController(),opts={capture:true,signal:events.signal};
    let drag=null,moved=false,last=e,start=e;
    const timer=lift&&setTimeout(()=>{
      if(!el.isConnected)return finish(false);
      if(onTap){start=last;el.setPointerCapture(pointerId);}
      haptic();drag=lift(start);quiet=true;el.classList.add('lifted');
    },300);
    function finish(commit){
      clearTimeout(timer);events.abort();cancel=null;holding=false;el.classList.remove('lifted');
      if(drag&&onTap&&el.hasPointerCapture(pointerId))el.releasePointerCapture(pointerId);
      drag?.end(commit&&moved&&el.isConnected);
    }
    cancel=()=>{quiet=true;finish(false);};
    window.addEventListener('blur',ev=>{if(ev.target===window)cancel();},opts);
    window.addEventListener('pagehide',cancel,opts);
    window.addEventListener('pointerdown',ev=>{if(ev.pointerId!==pointerId)cancel();},opts);
    window.addEventListener('pointermove',ev=>{if(ev.pointerId!==pointerId)return;
      if(!el.isConnected)return cancel();
      last=ev;
      if(drag){moved=true;drag.move(ev.clientX-start.clientX,ev.clientY-start.clientY);return;}
      const distance=Math.hypot(ev.clientX-clientX,ev.clientY-clientY);
      if(distance>8)clearTimeout(timer); // The map already has the press and can pan.
      if(onTap?distance>=10:distance>8)cancel();
    },opts);
    window.addEventListener('pointerup',ev=>{if(ev.pointerId!==pointerId)return;
      if(onTap){
        quiet=true;
        if(drag){
          const dx=ev.clientX-start.clientX,dy=ev.clientY-start.clientY;
          moved=Math.hypot(dx,dy)>6;
          if(moved)drag.move(dx,dy);
        }else if(el.isConnected&&ev.timeStamp-e.timeStamp<300&&Math.hypot(ev.clientX-clientX,ev.clientY-clientY)<10){
          finish(false);suppressHoldClick();onTap();return;
        }
      }
      finish(true);},opts);
    window.addEventListener('pointercancel',ev=>{if(ev.pointerId===pointerId)cancel();},opts);
  });
  return ()=>cancel?.();
}

// All flat-map points use the same magnifier while lifted.
export function holdMapPoint(map,marker,p,onLift){
  holdToMove(marker.getElement(),on=>on?marker.dragging.enable():marker.dragging.disable(),()=>{
    const {lens,move,drop}=onLift(),original=marker.getLatLng(),start=map.latLngToContainerPoint(original);
    map.dragging.disable();lens.show(start,p);
    return {move(dx,dy){const at={x:start.x+dx,y:start.y+dy},ll=map.containerPointToLatLng(at);marker.setLatLng(ll);move?.(ll);lens.show(at,p);},
      end(commit){lens.hide();map.dragging.enable();suppressHoldClick();
        if(commit)drop(marker.getLatLng());else{marker.setLatLng(original);move?.(null);}}};
  });
}
