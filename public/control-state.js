import {say} from './device.js';

// Settings and the layer picker edit one preference. Each radio group takes one Tab stop.
export function installThemeChoices(groups,choose){
  const choices=[];
  for(const group of groups){
    const buttons=[...group.querySelectorAll('[data-theme]')];
    choices.push(...buttons);
    buttons.forEach((button,i)=>{
      button.onclick=()=>choose(button.dataset.theme);
      button.onkeydown=e=>{
        const step={ArrowLeft:-1,ArrowUp:-1,ArrowRight:1,ArrowDown:1}[e.key];
        if(!step)return;
        e.preventDefault();
        const next=buttons[(i+step+buttons.length)%buttons.length];
        next.focus();next.click();
      };
    });
  }
  return pref=>{
    for(const button of choices){
      const on=button.dataset.theme===pref;
      button.classList.toggle('selected',on);
      button.setAttribute('aria-checked',String(on));
      button.tabIndex=on?0:-1;
    }
  };
}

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

export function closeMapPopovers(popovers,{except,restoreFocus=false}={}){
  let closed=false;
  for(const [button,panel] of popovers){
    if(panel.hidden||panel===except)continue;
    panel.hidden=true;
    button.setAttribute('aria-expanded','false');
    if(restoreFocus)button.focus();
    closed=true;
  }
  return closed;
}

export function installToast(box,events=window){
  let timer,tipVisible=false;
  const hide=()=>{clearTimeout(timer);box.hidden=true;tipVisible=false;};
  const clearTip=()=>{if(tipVisible)hide();};
  events.addEventListener('pagechange',clearTip);
  events.addEventListener('sheetstate',clearTip);
  return (message,undo,{tip=false}={})=>{
    const text=box.ownerDocument.createElement('span');
    text.className='toast-text';
    text.textContent=say(message);
    box.replaceChildren(text);
    const actionable=typeof undo==='function';
    if(actionable){
      const button=box.ownerDocument.createElement('button');
      button.type='button';button.textContent='Undo';
      button.onclick=()=>{hide();button.disabled=true;undo();};
      box.append(button);
    }
    tipVisible=tip;box.hidden=false;clearTimeout(timer);
    timer=setTimeout(hide,Math.max(actionable?8000:4500,1800+text.textContent.length*60));
  };
}

// Keep the release click from a swipe suppressed until a fresh pointer press.
// Keyboard and assistive-technology clicks have no pointer click count.
export function installToolRoller(button,roll,activate){
  let press=null,moved=false,rolled=false;
  button.addEventListener('pointerdown',e=>{
    if(!e.isPrimary)return;
    press={id:e.pointerId,x:e.clientX,y:e.clientY};moved=rolled=false;
    button.setPointerCapture(e.pointerId);
  });
  function track(e){
    if(press?.id!==e.pointerId)return;
    const dy=e.clientY-press.y;
    if(Math.hypot(e.clientX-press.x,dy)>=10)moved=true;
    if(!rolled&&Math.abs(dy)>=18){rolled=true;roll(dy<0?1:-1);}
  }
  button.addEventListener('pointermove',track);
  button.addEventListener('pointerup',e=>{if(press?.id===e.pointerId){track(e);press=null;}});
  button.addEventListener('pointercancel',()=>{press=null;moved=true;});
  button.addEventListener('wheel',e=>{e.preventDefault();if(Math.abs(e.deltaY)>4)roll(e.deltaY>0?1:-1);},{passive:false});
  button.addEventListener('keydown',e=>{if(e.key==='ArrowUp'||e.key==='ArrowDown'){e.preventDefault();roll(e.key==='ArrowUp'?1:-1);}});
  button.addEventListener('click',e=>{if(e.detail===0||!moved)activate();});
}
