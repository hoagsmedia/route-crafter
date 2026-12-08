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
    // Phones not opened for a month are left out here (Settings lists them all, to rename or remove).
    const recent=list.filter(d=>Date.now()-Date.parse(d.seen)<30*86400000||status(d)),hidden=list.length-recent.length;
    const manage=node('button',{type:'button',className:'send-manage',textContent:hidden?`Manage devices (${hidden} more)`:'Manage devices',onclick:()=>{close();window.dispatchEvent(new Event('open-devices'));}});
    menu.replaceChildren(node('p',{className:'send-title',textContent:'Save offline on'}),...recent.map(d=>{
      const row=node('button',{type:'button',role:'menuitem',disabled:sending.has(d.id),onclick:async()=>{if(sending.has(d.id))return;sending.add(d.id);row.disabled=true;try{const message=await send(d);close();toast(message);}catch(e){toast(e.message);}finally{sending.delete(d.id);row.disabled=false;if(!menu.hidden&&!row.isConnected)fill();}}});
      row.innerHTML=`<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PHONE}</svg><span class="send-name"><b></b><small></small></span>`;
      row.querySelector('b').textContent=d.name;row.querySelector('small').textContent=status(d)||`App last opened ${ago(d.seen)}`;
      return row;}),manage);}
  button.addEventListener('click',()=>{if(menu.hidden){menu.hidden=false;button.setAttribute('aria-expanded','true');fill();}else close();});
  const away=e=>{if(!button.isConnected)return document.removeEventListener('pointerdown',away,true);if(!menu.hidden&&!menu.contains(e.target)&&!button.contains(e.target))close();};
  document.addEventListener('pointerdown',away,true);
  return menu;
}

/** Settings: your devices, to rename (tap) or remove (×); Select removes several at once. `current` is this device's id
 * in the app, else null. */
export async function deviceSettings(box,{api,toast,ask,current},picked=null){
  let list;try{list=await api('devices');}catch(e){box.replaceChildren(node('p',{className:'set-row helper',textContent:e.message}));return;}
  if(!list.length){box.replaceChildren(node('p',{className:'set-row helper',textContent:'Open the Route Crafter app on your iPhone once while connected, and it will appear here.'}));return;}
  const opts={api,toast,ask,current},again=(next=picked)=>deviceSettings(box,opts,next);
  const selecting=!!picked,old=d=>Date.now()-Date.parse(d.seen)>=30*86400000;
  const bar=node('div',{className:'set-row device-bar'});
  if(!selecting)bar.append(node('span',{className:'set-label',textContent:`${list.length} ${list.length===1?'device':'devices'}`}),node('button',{type:'button',className:'device-action',textContent:'Select',onclick:()=>again(new Set())}));
  else{const stale=list.filter(old).map(d=>d.id),all=picked.size===list.length;
    bar.append(node('button',{type:'button',className:'device-action',textContent:all?'None':'All',onclick:()=>again(new Set(all?[]:list.map(d=>d.id)))}),
      ...(stale.length?[node('button',{type:'button',className:'device-action',textContent:'Not opened this month',onclick:()=>again(new Set(stale))})]:[]),
      node('span',{className:'set-label'}),
      node('button',{type:'button',className:'device-action danger',disabled:!picked.size,textContent:`Remove${picked.size?` (${picked.size})`:''}`,onclick:async()=>{
        const n=picked.size;if(!await ask({title:`Remove ${n} ${n===1?'device':'devices'}?`,message:'Each appears again if the app opens there. Maps already saved on them stay.',confirm:'Remove',danger:true}))return;
        let failed=0;for(const id of picked){try{await api(`devices/${id}`,'DELETE');}catch{failed++;}}
        if(failed)toast(`${failed} could not be removed`);again(null);}}),
      node('button',{type:'button',className:'device-action',textContent:'Done',onclick:()=>again(null)}));}
  box.replaceChildren(bar,...list.map(d=>{
    const row=node('div',{className:'set-row device-row'}),name=node('button',{type:'button',className:'device-name'});
    name.innerHTML=`${selecting?'<span class="device-check" aria-hidden="true"></span>':''}<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PHONE}</svg><span class="set-label"><b></b><small></small></span>`;
    name.querySelector('b').textContent=d.name;name.querySelector('small').textContent=(d.id===current?'This device · ':'')+`App last opened ${ago(d.seen)}`;
    if(selecting){const on=picked.has(d.id);row.classList.toggle('picked',on);name.setAttribute('role','checkbox');name.setAttribute('aria-checked',String(on));
      name.onclick=()=>{const next=new Set(picked);if(on)next.delete(d.id);else next.add(d.id);again(next);};row.append(name);return row;}
    name.setAttribute('aria-label',`Rename ${d.name}`);
    name.onclick=async()=>{const next=await ask({title:'Rename device',input:{value:d.name,placeholder:'iPhone'},confirm:'Save'});
      if(next===null||next===d.name)return;try{await api(`devices/${d.id}`,'PATCH',{name:next});again();}catch(e){toast(e.message);}};
    const remove=node('button',{type:'button',className:'device-remove',ariaLabel:`Remove ${d.name}`,textContent:'×'});
    remove.onclick=async()=>{if(!await ask({title:`Remove “${d.name}”?`,message:d.id===current?'This device appears again the next time the app opens.':'It appears again if the app opens there. Maps already saved on it stay.',confirm:'Remove',danger:true}))return;
      try{await api(`devices/${d.id}`,'DELETE');again();}catch(e){toast(e.message);}};
    row.append(name,remove);return row;}));
}
