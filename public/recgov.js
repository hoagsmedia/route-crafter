// Recreation.gov trailheads, trail recreation areas and permit entry points, from the copy on your server (no request
// leaves it). Each kind has its own switch under Recreation.gov in Map layers; places show once the view is zoomed in.
const KEY='route-crafter-recgov-kinds',KINDS={facility:'Facility',recarea:'Recreation area','permit-entrance':'Permit entry point'};
const shown=()=>{try{const v=JSON.parse(localStorage.getItem(KEY)||'[]');return new Set(Array.isArray(v)?v.filter(k=>k in KINDS):[]);}catch{return new Set();}};
const el=(tag,props={},...kids)=>{const n=Object.assign(document.createElement(tag),props);n.append(...kids.filter(Boolean));return n;};

export function recgovCard(p,{link=true}={}){
  const kind=p.kind==='facility'&&p.type?p.type:KINDS[p.kind]||'';
  return el('div',{className:'recgov-card'},
    el('b',{textContent:p.name||'Unnamed'}),
    el('small',{textContent:[kind,p.permit&&`Permit: ${p.permit}`].filter(Boolean).join(' · ')}),
    p.activities?.length?el('p',{className:'recgov-acts',textContent:p.activities.map(a=>a.toLowerCase()).join(', ')}):null,
    p.description?el('p',{textContent:p.description}):null,
    p.directions?el('p',{className:'recgov-dir',textContent:'Directions: '+p.directions}):null,
    ...[['Entry code',p.code],['District',p.district],['Town',p.town],['Phone',p.phone],['Facility ID',p.facility],['Recreation area ID',p.recarea],
      ['Reservable',typeof p.reservable==='boolean'?(p.reservable?'Yes':'No'):null],['Updated',p.updated]].filter(([,v])=>v).map(([k,v])=>el('p',{textContent:k+' · '+v})),
    p.details?.length?el('details',{},el('summary',{textContent:'More RIDB details'}),...p.details.map(d=>el('p',{textContent:d.name+' · '+d.value}))):null,
    ...(link?[...(p.links||[]),...(p.media||[])].map(r=>el('p',{},el('a',{href:r.url,target:'_blank',rel:'noopener noreferrer',textContent:r.title||r.type||'Resource'}),r.credit?' · '+r.credit:'',r.description?' · '+r.description:'')):[]),
    link&&p.url?el('a',{href:p.url,target:'_blank',rel:'noopener',textContent:'Open on Recreation.gov ↗'}):null);
}

export function installRecGov({map,api,toast,getScene}){
  const layer=L.layerGroup().addTo(map),boxes=[...document.querySelectorAll('[data-recgov]')],marks=new Map();
  let kinds=shown(),request=0,warned=false,saidTruncated=false,timer;
  const credit=document.getElementById('ridb-credit');
  let renderedScene;
  const clear=()=>{layer.clearLayers();for(const marker of marks.values())marker.remove();marks.clear();};
  // Markers are kept by id between loads, so a pan (or a popup's auto-pan) never rebuilds them or closes an open card.
  async function load(){
    const id=++request,scene=getScene();credit.hidden=!kinds.size;
    if(scene!==renderedScene){clear();renderedScene=scene;}
    if(!kinds.size)return clear();
    const b=(scene||map).getBounds();if(b.getEast()-b.getWest()>2||b.getNorth()-b.getSouth()>2)return clear();// zoomed out: nothing to ask for
    const q=new URLSearchParams({west:b.getWest().toFixed(4),south:b.getSouth().toFixed(4),east:b.getEast().toFixed(4),north:b.getNorth().toFixed(4),kinds:[...kinds].join(',')});
    let r;try{r=await api('recgov?'+q);}catch(e){if(id===request&&!warned){warned=true;toast(e.message);}return;}
    const gl=scene?await import('/maplibre/maplibre-gl.mjs'):null;
    if(id!==request||scene!==getScene())return;
    if(!r.available){clear();if(!warned){warned=true;toast('Recreation.gov data has not been downloaded to your server yet.');}return;}
    warned=false;
    const keep=new Set(r.points.filter(p=>kinds.has(p.kind)).map(p=>p.kind+':'+p.id));
    for(const [k,m] of marks)if(!keep.has(k)){if(scene)m.remove();else layer.removeLayer(m);marks.delete(k);}
    for(const p of r.points){const k=p.kind+':'+p.id;if(!keep.has(k)||marks.has(k))continue;
      // A 32 px tap target around the small dot; named for screen readers; Enter or Space opens it.
      if(scene){
        const button=el('button',{className:'recgov-mark',title:p.name},el('span',{className:'recgov-dot '+p.kind}));
        button.setAttribute('aria-label',p.name||KINDS[p.kind]);
        const marker=new gl.Marker({element:button}).setLngLat([p.lng,p.lat]).setPopup(new gl.Popup({offset:16}).setDOMContent(recgovCard(p))).addTo(scene);
        marks.set(k,marker);continue;
      }
      const m=L.marker([p.lat,p.lng],{title:`${p.name||'Unnamed'} (${KINDS[p.kind]}). Press Enter for details.`,icon:L.divIcon({className:'recgov-mark',html:`<span class="recgov-dot ${p.kind}"></span>`,iconSize:[32,32],iconAnchor:[16,16]})})
        .bindTooltip(el('span',{textContent:p.name}),{direction:'top',offset:[0,-16]}).bindPopup(()=>recgovCard(p)).addTo(layer);
      marks.set(k,m);}
    if(r.truncated&&!saidTruncated)toast('Showing the first 400 Recreation.gov places here. Zoom in for the rest.');saidTruncated=r.truncated;
  }
  map.getContainer().addEventListener('keydown',e=>{const t=e.target.closest?.('.recgov-mark');if(t&&(e.key==='Enter'||e.key===' ')){e.preventDefault();t.click();}});
  for(const box of boxes){box.checked=kinds.has(box.dataset.recgov);
    box.onchange=()=>{const was=kinds.size;kinds=new Set(boxes.filter(b=>b.checked).map(b=>b.dataset.recgov));
      try{localStorage.setItem(KEY,JSON.stringify([...kinds]));}catch{}
      if(!was&&kinds.size&&map.getZoom()<9)toast('Zoom in to see Recreation.gov places.');clear();load();};}
  const schedule=()=>{if(!kinds.size)return;clearTimeout(timer);timer=setTimeout(load,300);};
  window.addEventListener('view3d',schedule);map.on('moveend',schedule);
  load();
}
