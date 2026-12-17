const KEY='route-crafter-water',SRC_KEY='route-crafter-water-sources';
const LABEL={spring:'Spring',tap:'Water tap',campground:'Campground water',gauge:'Stream gauge'};
const el=(tag,props={},...kids)=>{const n=Object.assign(document.createElement(tag),props);n.append(...kids.filter(Boolean));return n;};
export const waterName=w=>w.name||(w.kind==='tap'&&w.sure?'Drinking water':LABEL[w.kind])||'Water';
const WARNING='May be dry or off. Check before relying on it.';
const DRY='May be dry. Carry enough to reach sure water.';
const CROSSING='Live reading. Creeks can still be unsafe to cross.';

export function waterChoices(){
  try{
    const saved=JSON.parse(localStorage.getItem(SRC_KEY));
    if(Array.isArray(saved)){
      const choices=[...new Set(saved.map(s=>s==='osm'||s==='usgs'?'natural':s))].filter(s=>['ridb','natural','flow'].includes(s));
      if(choices.length)return choices;
    }
  }catch{}
  return ['ridb'];
}
export const waterSources=choices=>choices.flatMap(s=>s==='natural'?['osm','usgs']:[s]);

/** Gaps include both ends of the route and every separate pass by a sure source. */
export function longestDryStretch(total,sources){
  const stops=sources.filter(w=>w.sure&&w.kind!=='gauge').flatMap(w=>w.visits??[w.along])
    .filter(Number.isFinite).sort((a,b)=>a-b);
  if(!stops.length)return null;
  let last=0,longest=0;
  for(const m of stops){const stop=Math.max(0,Math.min(total,m));longest=Math.max(longest,stop-last);last=stop;}
  return Math.max(longest,total-last);
}
export const visibleWater=(w,zoom)=>zoom>=12||w.sure||w.kind==='spring'&&!!w.name;

function age(at){
  const minutes=Math.max(0,Math.floor((Date.now()-Date.parse(at))/60000));
  if(minutes<1)return 'just now';
  if(minutes<60)return minutes+' min ago';
  if(minutes<1440)return Math.floor(minutes/60)+' hr ago';
  const days=Math.floor(minutes/1440);
  return days+(days===1?' day ago':' days ago');
}
export const gaugeReading=w=>waterName(w)+' · '+w.flow+' cfs · '+age(w.at);
export function waterCard(w){
  if(w.kind==='gauge')return el('div',{className:'water-card'},el('b',{textContent:gaugeReading(w)}),el('p',{className:'helper',textContent:CROSSING}));
  const kind=w.kind==='campground'?'Campground water · usually on in season':w.kind==='tap'&&w.sure?'Drinking water':LABEL[w.kind];
  const notes=[kind,w.handPump?'Hand pump':w.pump?'Pump':'',w.seasonal?'Seasonal':'',w.drinkable===false?'Marked non-potable':w.drinkable===true?(w.kind==='spring'?'Tagged drinkable · treat anyway':'Marked drinkable'):''].filter(Boolean).join(' · ');
  return el('div',{className:'water-card'},el('b',{textContent:waterName(w)}),el('small',{textContent:notes}),
    el('p',{className:'helper',textContent:w.sure?WARNING:DRY}));
}

function groupCard(items){return el('div',{className:'water-card water-group'},...items.map(waterCard));}

export function waterSymbol(w){
  if(w.kind==='gauge')return '<span class="water-wave" aria-hidden="true">≋</span>';
  return '<svg class="water-drop'+(w.sure?' sure':'')+'" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3c-2.4 4-6 7.6-6 11.2a6 6 0 0 0 12 0C18 10.6 14.4 7 12 3Z"/></svg>';
}

function groupNearby(items,project){
  const groups=[],cells=new Map();
  for(const w of items){
    const p=project(w),x=Math.floor(p.x/28),y=Math.floor(p.y/28);
    let match;
    for(let i=x-1;i<=x+1&&!match;i++)for(let j=y-1;j<=y+1&&!match;j++)
      match=cells.get(i+','+j)?.find(g=>Math.hypot(g.x-p.x,g.y-p.y)<28);
    if(match){match.items.push(w);continue;}
    const group={x:p.x,y:p.y,items:[w]},key=x+','+y;
    groups.push(group);
    if(!cells.has(key))cells.set(key,[]);
    cells.get(key).push(group);
  }
  return groups;
}

export function installWater({map,api,toast,getScene}){
  const box=document.getElementById('water-toggle'),layer=L.layerGroup().addTo(map),marks=new Map();
  const pickers=[...document.querySelectorAll('[data-water-source]')],picksBox=document.getElementById('water-sources');
  let on=false,request=0,timer,refresh,renderedScene,lastZoomMessage='',choices=waterChoices();
  try{on=localStorage.getItem(KEY)==='1';}catch{}
  if(box)box.checked=on;if(picksBox)picksBox.hidden=!on;
  for(const p of pickers){p.checked=choices.includes(p.dataset.waterSource);
    p.onchange=()=>{const next=pickers.filter(x=>x.checked).map(x=>x.dataset.waterSource);
      if(!next.length){p.checked=true;return;}
      choices=next;try{localStorage.setItem(SRC_KEY,JSON.stringify(choices));}catch{}
      window.dispatchEvent(new Event('waterchoices'));clear();load();};}
  const clear=()=>{layer.clearLayers();for(const m of marks.values())m.remove();marks.clear();};
  async function load(){
    clearTimeout(refresh);
    const id=++request,scene=getScene(),view=scene||map;
    if(scene!==renderedScene){clear();renderedScene=scene;}
    if(!on)return clear();
    if(document.hidden)return;
    const b=view.getBounds(),zoom=view.getZoom()+(scene?1:0),width=b.getEast()-b.getWest(),height=b.getNorth()-b.getSouth();
    const small=width<=.6&&height<=.6;
    const sources=waterSources(choices).filter(s=>(small||!['osm','flow'].includes(s))&&(zoom>=12||s!=='flow'));
    const tooWide=width>3||height>3;
    const limited=choices.some(s=>s==='natural'||s==='flow')&&(!small||zoom<12);
    const message=limited?'Zoom in for springs, taps and flow.':tooWide?'Zoom in to see water sources.':'';
    if(message&&message!==lastZoomMessage)toast(message);
    lastZoomMessage=message;
    if(tooWide||!sources.length)return clear();
    let r;try{r=await api('water-sources?'+new URLSearchParams({west:b.getWest(),south:b.getSouth(),east:b.getEast(),north:b.getNorth(),zoom,sources:sources.join(',')}));}
    catch(e){if(id===request){clear();toast(e.message);}return;}
    const gl=scene?await import('/maplibre/maplibre-gl.mjs'):null;
    if(id!==request||scene!==getScene())return;
    if(!document.hidden&&sources.includes('flow'))refresh=setTimeout(load,r.flowPending?4100:15*60000);
    const at=w=>scene?scene.project([w.lng,w.lat]):map.latLngToContainerPoint([w.lat,w.lng]);
    const groups=groupNearby(r.sources.filter(w=>visibleWater(w,zoom)),at);
    // Include changing readings, reliability and click behavior in marker reuse.
    const keyOf=g=>JSON.stringify([zoom>=16,g.items]),keep=new Set(groups.map(keyOf));
    for(const [k,m] of marks)if(!keep.has(k)){if(scene)m.remove();else layer.removeLayer(m);marks.delete(k);}
    for(const g of groups){
      const k=keyOf(g);if(marks.has(k))continue;
      const {items}=g,one=items.length===1,w=items[0],gauges=items.filter(x=>x.kind==='gauge'),gauge=gauges[0];
      const water=items.find(x=>x.kind!=='gauge'),sureCount=items.filter(x=>x.sure).length;
      const lat=items.reduce((s,x)=>s+x.lat,0)/items.length,lng=items.reduce((s,x)=>s+x.lng,0)/items.length;
      const label=one?(gauge?waterName(w)+' · '+w.flow+' cfs':waterName(w)):`${items.length} ${gauge?(water?'water and flow records':'stream gauges'):'water sources'} (${sureCount} sure)`;
      const flows=gauges.map(x=>Number(x.flow)),low=Math.min(...flows),high=Math.max(...flows);
      const reading=gauge?waterSymbol(gauge)+'<span class="water-cfs">'+(low===high?low:low+'–'+high)+'</span>':'';
      const html=(water?waterSymbol({...water,sure:sureCount===items.length}):'')+reading+(one?'':`<span class="water-count">${items.length}</span>`);
      const classes='water-mark'+(gauge?' with-flow':'');
      const zoomIn=()=>{const lats=items.map(x=>x.lat),lngs=items.map(x=>x.lng),pad=.0006;
        if(scene)scene.fitBounds([[Math.min(...lngs)-pad,Math.min(...lats)-pad],[Math.max(...lngs)+pad,Math.max(...lats)+pad]],{padding:80,maxZoom:16});
        else map.fitBounds([[Math.min(...lats)-pad,Math.min(...lngs)-pad],[Math.max(...lats)+pad,Math.max(...lngs)+pad]],{padding:[80,80],maxZoom:17,animate:true});};
      if(scene){const button=el('button',{className:classes,title:label});button.innerHTML=html;button.setAttribute('aria-label',label);
        const marker=new gl.Marker({element:button}).setLngLat([lng,lat]);
        if(one||zoom>=16){
          const content=()=>one?waterCard(w):groupCard(items);
          const popup=new gl.Popup({offset:14}).setDOMContent(content());
          if(gauge)popup.on('open',()=>popup.setDOMContent(content()));
          marker.setPopup(popup);
        }else button.onclick=e=>{e.stopPropagation();zoomIn();};
        marks.set(k,marker.addTo(scene));continue;}
      const m=L.marker([lat,lng],{title:label,icon:L.divIcon({className:classes,html,iconSize:[28,28],iconAnchor:[14,14]})}).bindTooltip(el('span',{textContent:label}),{direction:'top',offset:[0,-12]});
      if(one||zoom>=16)m.bindPopup(()=>one?waterCard(w):groupCard(items));else m.on('click',zoomIn);
      marks.set(k,m.addTo(layer));}
  }
  if(box)box.onchange=()=>{on=box.checked;if(picksBox)picksBox.hidden=!on;try{localStorage.setItem(KEY,on?'1':'0');}catch{}window.dispatchEvent(new Event('waterchoices'));lastZoomMessage='';clear();load();};
  const schedule=()=>{if(!on)return;clearTimeout(timer);timer=setTimeout(load,350);};
  window.addEventListener('view3d',schedule);map.on('moveend',schedule);
  document.addEventListener('visibilitychange',()=>{
    clearTimeout(refresh);clearTimeout(timer);
    if(!document.hidden&&on)load();
  });
  load();
}
