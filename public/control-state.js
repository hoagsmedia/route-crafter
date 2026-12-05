import {say} from './device.js';

// Descriptions are shared across redraws, including controls inside menus and sheets.
const descriptions=new Map();
export function availability(control,reason='',title=control.dataset.actionTitle??control.title){
  control.dataset.actionTitle=title;
  control.disabled=!!reason;
  control.title=say(reason||title);
  if(!reason){control.removeAttribute('aria-describedby');delete control.dataset.reason;return;}
  const message=say(reason);
  if(!descriptions.has(message)){
    const hint=document.createElement('span');hint.hidden=true;hint.id='control-reason-'+descriptions.size;
    hint.textContent=message;document.body.append(hint);descriptions.set(message,hint.id);
  }
  control.dataset.reason=message;
  control.setAttribute('aria-describedby',descriptions.get(message));
}
// Run once per frame with the most recent input.
export function onNextFrame(run,request=callback=>requestAnimationFrame(callback)){
  let queued=false,latest;
  return value=>{
    latest=value;
    if(queued)return;
    queued=true;request(()=>{queued=false;run(latest);});
  };
}

// A native disabled button has no click event. Track the whole gesture so dragging
// away and back, scrolling, or lifting one finger of a pinch cannot show a hint.
export function installControlHints(toast,root=document){
  const options={capture:true,passive:true};
  let tap=null;
  const cancel=()=>{tap=null;};
  const nearStart=touch=>touch?.identifier===tap.id&&Math.hypot(touch.clientX-tap.x,touch.clientY-tap.y)<10;
  root.addEventListener('touchstart',event=>{
    const control=event.target.closest?.('[data-reason]'),touch=event.touches[0];
    tap=control?.disabled&&event.touches.length===1
      ?{control,id:touch.identifier,x:touch.clientX,y:touch.clientY,time:event.timeStamp}:null;
  },options);
  root.addEventListener('touchmove',event=>{
    if(tap&&(!nearStart(event.touches[0])||tap.control.closest('.sheet.dragging')))cancel();
  },options);
  root.addEventListener('touchcancel',cancel,options);
  root.addEventListener('scroll',cancel,options);
  root.addEventListener('touchend',event=>{
    if(tap&&!event.touches.length&&nearStart(event.changedTouches[0])&&event.timeStamp-tap.time<500&&
       tap.control.disabled&&tap.control.isConnected&&!tap.control.closest('.sheet.dragging'))toast(tap.control.dataset.reason);
    cancel();
  },options);
}
