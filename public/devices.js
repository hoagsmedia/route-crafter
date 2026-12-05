// The menu of a person's phones, opened from a computer to send something (a route, a map area) for the Route Crafter
// app to save offline there the next time it opens.
export const PHONE='<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>';
const ago=t=>{const m=(Date.now()-Date.parse(t))/60000;return m<2?'just now':m<60?`${Math.round(m)} min ago`:m<2880?`${Math.round(m/60)} h ago`:`${Math.round(m/1440)} days ago`;};
const node=(tag,props={},...kids)=>{const n=Object.assign(document.createElement(tag),props);n.append(...kids);return n;};

/** Makes `button` open the menu, and returns the menu to place next to it. `status(device)` gives a line about this
 * item on that device (or null), `send(device)` sends it and returns the message to show. */
export function deviceMenu(button,{api,toast,title,status=()=>null,send}){
  const menu=node('div',{className:'more-menu send-menu',role:'menu',hidden:true});
  button.setAttribute('aria-haspopup','menu');button.setAttribute('aria-expanded','false');button.title=title;
  const close=()=>{menu.hidden=true;button.setAttribute('aria-expanded','false');};
  const note=text=>menu.replaceChildren(node('p',{className:'helper send-note',textContent:text}));
  const sending=new Set();
  async function fill(){note('Loading your devices…');let list;try{list=await api('devices');}catch(e){return note(e.message);}
    if(!list.length)return note('Open the Route Crafter app on your iPhone once while connected, and it will appear here.');
    menu.replaceChildren(node('p',{className:'send-title',textContent:'Save offline on'}),...list.map(d=>{
      const row=node('button',{type:'button',role:'menuitem',disabled:sending.has(d.id),onclick:async()=>{if(sending.has(d.id))return;sending.add(d.id);row.disabled=true;try{const message=await send(d);close();toast(message);}catch(e){toast(e.message);}finally{sending.delete(d.id);row.disabled=false;if(!menu.hidden&&!row.isConnected)fill();}}});
      row.innerHTML=`<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PHONE}</svg><span class="send-name"><b></b><small></small></span>`;
      row.querySelector('b').textContent=d.name;row.querySelector('small').textContent=status(d)||`App last opened ${ago(d.seen)}`;
      return row;}));}
  button.addEventListener('click',()=>{if(menu.hidden){menu.hidden=false;button.setAttribute('aria-expanded','true');fill();}else close();});
  const away=e=>{if(!button.isConnected)return document.removeEventListener('pointerdown',away,true);if(!menu.hidden&&!menu.contains(e.target)&&!button.contains(e.target))close();};
  document.addEventListener('pointerdown',away,true);
  return menu;
}
