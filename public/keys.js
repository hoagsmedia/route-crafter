import {orbitKey} from './gestures.js';
// Keyboard shortcuts for the map tools. Each one presses the same on-screen control, so a shortcut
// always does exactly what the button does (3D, Snap/Straight line, undo…). Press ? for the list.
const $=id=>document.getElementById(id);
const click=id=>()=>$(id)?.click();

export function installKeys({open,setMode,tools,toast}){
  // No Navigate (hike recording) on a computer.
  const desk=matchMedia('(min-width:700px) and (hover:hover) and (pointer:fine)').matches;
  const tabs=desk?['routes','offline','settings']:['routes','activities','offline','settings'];
  const cycleBase=()=>{const shown=[...document.querySelectorAll('#layers-popover [data-layer]')],now=shown.findIndex(b=>b.classList.contains('selected')),next=shown[(now+1)%shown.length];if(!next)return;next.click();toast(`Basemap: ${next.lastChild.textContent}`);};
  const toggleSnap=()=>{const s=$('snap-mode');document.querySelector(`#mode-menu [data-snap="${s.value==='snap'?'point':'snap'}"]`)?.click();};
  const groups=[
    ['Route',[
      ['D','Add route points',()=>{open('plan',{size:'peek'});setMode('draw');}],
      ['C','Add waypoint',()=>{open('plan',{size:'peek'});setMode('checkpoint');}],
      ['S','Switch Snap to trails / Straight line',toggleSnap],
      ['H','Trace by hand (drag along a trail you see)',()=>{document.querySelector('#mode-menu [data-snap="trace"]')?.click();}],
      ['⌘Z','Undo',click('undo')],
      ['⇧⌘Z','Redo',click('redo')],
      ['⌘S','Save route',click('save')],
      ['F','Fit the route on screen',click('north')]]],
    ['Create',[
      ['W','Add bookmark',()=>document.querySelector('.tools-bar [data-create="waypoint"]')?.click()],
      ['A','Add area',()=>document.querySelector('.tools-bar [data-create="area"]')?.click()],
      ['M','Measure',()=>document.querySelector('.tools-bar [data-create="measure"]')?.click()],
      ['I','Import GPX',()=>$('import')?.click()]]],
    ['Map',[
      ['T','3D terrain on / off',click('view-3d')],
      ['B','Next basemap (topo, satellite, hybrid, street)',cycleBase],
      ['L','Map layers',click('layers-button')],
      ['N','Night mode (red light, while recording)',click('night-toggle')],
      ['G','Show my location',click('locate')],
      ['/','Search places',click('search-button')],
      ['+ −','Zoom in / out',null],
      ['Space-drag','Move the map (also middle-button drag; works while tracing)',null],
      [orbitKey+'-drag','Tilt and rotate (switches to 3D)',null]]],
    ['Panels',[
      desk?['1–3','My Content, Offline, Settings',null]:['1–4','My Content, Record, Offline, Settings',null],
      ['Esc','Close menus and panels',null],
      ['?','This list',()=>show()]]]];
  const byKey=new Map();for(const [,items] of groups)for(const [key,,fn] of items)if(fn&&key.length===1)byKey.set(key.toLowerCase(),fn);

  let dialog=null;
  function show(){
    if(!dialog){dialog=document.createElement('dialog');dialog.id='keys-dialog';dialog.className='keys-dialog';dialog.setAttribute('aria-labelledby','keys-title');
      const close=Object.assign(document.createElement('button'),{className:'dialog-close icon',textContent:'×'});close.setAttribute('aria-label','Close keyboard shortcuts');close.onclick=()=>dialog.close();
      const title=Object.assign(document.createElement('h2'),{id:'keys-title',textContent:'Keyboard shortcuts'});
      dialog.append(close,title,...groups.map(([name,items])=>{const s=document.createElement('section');s.append(Object.assign(document.createElement('h3'),{textContent:name}));const dl=document.createElement('dl');for(const [key,what] of items){const dt=document.createElement('dt');for(const part of key.split(' '))dt.append(Object.assign(document.createElement('kbd'),{textContent:part}));dl.append(dt,Object.assign(document.createElement('dd'),{textContent:what}));}s.append(dl);return s;}));
      dialog.addEventListener('click',e=>{if(e.target===dialog)dialog.close();});document.body.append(dialog);}
    if(!dialog.open)dialog.showModal();
  }
  $('keys-open')?.addEventListener('click',show);

  // Advertise each shortcut on its control (screen readers and tooltips).
  for(const [id,key] of [['undo','Meta+Z'],['save','Meta+S'],['view-3d','T'],['night-toggle','N'],['layers-button','L'],['locate','G'],['search-button','/'],['north','F'],['create-button','W A M'],['zoom-in','+'],['zoom-out','-']]){const el=$(id);if(!el)continue;el.setAttribute('aria-keyshortcuts',key);const hint=key.replace('Meta+','⌘');if(el.title)el.title+=` (${hint})`;else if(el.getAttribute('aria-label'))el.title=`${el.getAttribute('aria-label')} (${hint})`;}

  document.addEventListener('keydown',e=>{
    if(e.defaultPrevented||e.isComposing)return;
    const t=e.target,typing=t instanceof HTMLElement&&(t.isContentEditable||/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    const mod=e.metaKey||e.ctrlKey;
    // ⌘Z / ⇧⌘Z (or Ctrl+Y) / ⌘S work anywhere except while typing (where the browser's own undo belongs).
    if(mod&&!e.altKey&&!typing&&(e.shiftKey&&e.key.toLowerCase()==='z'||!e.shiftKey&&e.key.toLowerCase()==='y'&&e.ctrlKey)&&!$('redo').disabled&&!document.querySelector('dialog[open]')){e.preventDefault();$('redo')?.click();return;}
    if(mod&&!e.altKey&&!e.shiftKey&&!typing){
      if(e.key.toLowerCase()==='z'&&!$('undo').disabled&&!document.querySelector('dialog[open]')){e.preventDefault();$('undo')?.click();return;}
      if(e.key.toLowerCase()==='s'){e.preventDefault();if(!$('save').disabled)$('save').click();return;}
    }
    if(typing||mod||e.altKey||document.querySelector('dialog[open]'))return;
    if(/^[1-4]$/.test(e.key)&&tabs[Number(e.key)-1]){e.preventDefault();open(tabs[Number(e.key)-1]);return;}
    if(e.key==='+'||e.key==='='){e.preventDefault();$('zoom-in')?.click();return;}
    if(e.key==='-'||e.key==='_'){e.preventDefault();$('zoom-out')?.click();return;}
    const fn=byKey.get(e.key==='?'?'?':e.key.toLowerCase());
    if(fn){e.preventDefault();fn();}
  });
  return {show};
}
