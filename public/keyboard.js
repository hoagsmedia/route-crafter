// On phones, a "Hide keyboard" button floats just above the on-screen keyboard while a text field has focus, so the
// keyboard can be put away without hunting for an empty spot to tap (Return in a notes box only adds a line). It is a
// popover so it sits above open dialogs (not in the small ask sheet, which has its own buttons there), and it lives inside the focused field's dialog so a modal one leaves it usable.
const typing=el=>el?.matches?.('textarea,input:not([type]),input[type=text],input[type=search],input[type=number],input[type=email],input[type=url],input[type=tel],input[type=password]')&&!el.matches('[readonly],[disabled]');
if(matchMedia('(pointer:coarse)').matches&&HTMLElement.prototype.showPopover){
  const b=document.createElement('button');b.type='button';b.className='hide-keyboard';b.popover='manual';b.setAttribute('aria-label','Hide keyboard');
  b.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="11" rx="2"/><path d="M7 8h.01M11 8h.01M15 8h.01M8 12h8M9 18l3 3 3-3"/></svg>';
  let timer=0;const vv=window.visualViewport;
  const place=()=>{if(vv)b.style.top=Math.round(vv.offsetTop+vv.height-54)+'px';};
  const hide=()=>{try{b.hidePopover();}catch{}};
  b.addEventListener('pointerdown',e=>e.preventDefault());// keep the field focused until the tap lands
  b.onclick=()=>{document.activeElement?.blur();hide();};
  document.addEventListener('focusin',e=>{if(!typing(e.target)||e.target.closest('.ask-dialog'))return;clearTimeout(timer);(e.target.closest('dialog')||document.body).append(b);hide();try{b.showPopover();}catch{}place();});
  document.addEventListener('focusout',()=>{clearTimeout(timer);timer=setTimeout(()=>{if(!typing(document.activeElement))hide();},100);});
  vv?.addEventListener('resize',place);vv?.addEventListener('scroll',place);
}
