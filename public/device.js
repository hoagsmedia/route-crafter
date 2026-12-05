// Instructions in the words of the device in hand: a touch screen taps and long-presses, a mouse clicks and
// right-clicks. Every hint and message is written once and passed through `say`.
export const touchDevice=()=>typeof matchMedia==='function'&&matchMedia('(hover: none) and (pointer: coarse)').matches;
const keep=(match,to)=>match[0]===match[0].toUpperCase()?to[0].toUpperCase()+to.slice(1):to;
export function say(text,touch=touchDevice()){
  if(typeof text!=='string')return text;
  // A hint written for both ("Right-click or long-press") keeps only the device's own gesture.
  text=text.replace(/\bright-click or long-press\b/gi,m=>keep(m,touch?'long-press':'right-click'));
  return touch
    ?text.replace(/\bright-click(s|ing)?\b/gi,(m,s='')=>keep(m,'long-press'+(s==='s'?'es':s)))
        .replace(/\bdouble-click\b/gi,m=>keep(m,'double-tap'))
        .replace(/\bclick(s|ing|ed)?\b/gi,(m,s='')=>keep(m,'tap'+(s==='ing'?'ping':s==='ed'?'ped':s)))
    :text.replace(/\blong-press(es|ing)?\b/gi,(m,s='')=>keep(m,'right-click'+(s==='es'?'s':s)))
        .replace(/\bdouble-tap\b/gi,m=>keep(m,'double-click'))
        .replace(/\btap(s|ping|ped)?\b/gi,(m,s='')=>keep(m,'click'+(s==='ping'?'ing':s==='ped'?'ed':s)));
}
// Static hints in the page (data-say elements, titles, labels and placeholders), reworded once at start.
export function sayPage(root=document){
  for(const node of root.querySelectorAll('[data-say]'))node.textContent=say(node.textContent);
  for(const node of root.querySelectorAll('[title],[aria-label],[placeholder]'))for(const a of ['title','aria-label','placeholder'])if(node.hasAttribute(a))node.setAttribute(a,say(node.getAttribute(a)));
}
