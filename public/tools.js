import {availability} from './control-state.js';
import {touchDevice,say} from './device.js';
import {ask,askDelete} from '/ask.js';
import {distance,polygonArea} from './geo.js';
import {routeOnGraph} from './routing.js';
import {TerrainTools} from './terrain-tools.js';
import {twoFingerSwipe,holdMapPoint} from './gestures.js';
import {formatDistance,units} from './units.js';
import {Offline} from './offline.js';
import {snapSaved} from './offline-network.js';
import {TILE_CACHE} from './packs.js';
import {parseInterchange,exportKML,toGeoJSON} from './interchange.js';
import {suppressHoldClick} from './hold.js';
import {deepLinkFit,login,storageKey} from './account.js';
import {accountChanged,bookmarkAccount,bookmarkWrite,localBookmarks,replayBookmarks,sendBookmark} from './bookmark-sync.js';
import {bookmarkIcon,bookmarkIconId,bookmarkIcons} from './bookmark-icons.js';
import {poiMenu,markPoi} from './poi-info.js';
import {poiAt} from './poi.js';
import {Marker} from '/maplibre/maplibre-gl.mjs';
import {bookmarkPins,movableBookmark} from './bookmark-pins.js';
import {loupe} from './loupe.js';
import {pointMenuRow} from './point-menu.js';
const $=id=>document.getElementById(id),node=(tag,text,cls)=>{const el=document.createElement(tag);if(text!==undefined)el.textContent=text;if(cls)el.className=cls;return el;};

// Drawing banner controls: icons, named for screen readers and on hover.
function iconButton(label,paths,action){const b=node('button',undefined,'icon-button');b.type='button';b.onclick=action;b.title=label;b.setAttribute('aria-label',label);b.innerHTML=`<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;return b;}
// Areas in the chosen units: acres (imperial) or hectares.
const formatArea=m2=>units()==='metric'?`${(m2/10000).toFixed(m2<100000?2:1)} ha`:`${(m2/4046.856).toFixed(m2<40468?2:1)} acres`;
function button(text,action,cls='small-action'){const b=node('button',text,cls);b.type='button';b.onclick=action;return b;}
const coords=p=>`${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`;
const bearing=(a,b)=>{const r=Math.PI/180,y=Math.sin((b.lng-a.lng)*r)*Math.cos(b.lat*r),x=Math.cos(a.lat*r)*Math.sin(b.lat*r)-Math.sin(a.lat*r)*Math.cos(b.lat*r)*Math.cos((b.lng-a.lng)*r);return (Math.atan2(y,x)/r+360)%360;};
export function installTools(ctx){
  const {map,api,toast,getDoc,getRoutes,getActivities,render,fit,panel,setDoc,closeRoute}=ctx;
  let active=null,points=[],markups=[],editing=null,photo='',base='topo',geometryEditing=null;
  const temporary=L.featureGroup().addTo(map),markupLayer=L.featureGroup().addTo(map);
  const offline=new Offline(toast),terrain=new TerrainTools(map,toast,getDoc,ctx.installMapDrawing,makeBookmarkPins);
  // Two-finger swipes on the flat map: up or down opens 3D facing the same way; left or right turns the map.
  // A turned flat map shows the compass, which faces north again.
  const flat=map._ml,needle=document.querySelector('#compass .needle'),turned=()=>{const b=flat.getBearing();document.body.classList.toggle('map-turned',Math.abs(b)>0.5);if(needle&&!terrain.view3D)needle.style.transform=b?`rotate(${-b}deg)`:'';};
  flat.on('rotate',turned);$('compass').onclick=()=>flat.easeTo({bearing:0,duration:500});
  const toggle3D=()=>{terrain.toggle3D(base);};
  twoFingerSwipe($('map'),{onVertical:()=>{if(terrain.view3D)return;terrain.camera3D={...terrain.camera3D,bearing:flat.getBearing()};toggle3D();},onRotate:dx=>flat.setBearing(flat.getBearing()-dx*.4)});
  const launch=button('☷ Tools',()=>{$('tools-dialog').showModal();refresh().catch(()=>{});},'map-button toolbox-launch');document.querySelector('.map-top').append(launch);
  const dialog=node('dialog',undefined,'tools-dialog');dialog.id='tools-dialog';dialog.innerHTML=`<button class="dialog-close icon" aria-label="Close tools">×</button><p class="eyebrow">YOUR ADVENTURE WORKBENCH</p><h2>Make more of the map.</h2><div class="tool-tabs"><button data-tool-tab="content">My Content</button><button data-tool-tab="offline">Offline</button></div>
  <section data-tool-pane="content" hidden><div class="search-row"><label><span class="sr-only">Folder</span><select id="content-folder"><option value="">All folders</option></select></label><label class="content-search"><span class="sr-only">Search</span><input id="content-search" type="search" placeholder="Search bookmarks"></label></div><div id="content-items"></div><button id="export-content" class="small-action">Export all content as GeoJSON</button><label class="button small-action">Import GPX / KML / GeoJSON<input type="file" id="import-geojson" accept=".geojson,.json,.gpx,.kml,application/geo+json" hidden></label></section>
  
  <section data-tool-pane="offline" hidden><p class="helper">Save routes and the walking network for this map area to this browser before heading out. Routing can then run locally, without reaching your server.</p><button id="offline-trip" class="primary">Save trip & trail network offline</button><div id="offline-status"></div><h3>Download basemap area</h3><p class="helper">Only use a tile provider that explicitly allows offline downloads. Standard OpenStreetMap, OpenTopoMap and Esri endpoints are not bulk-downloaded.</p><label>Licensed HTTPS tile URL<input id="offline-url" placeholder="https://your-provider/{z}/{x}/{y}.png"></label><label>Attribution<input id="offline-credit"></label><label class="checkbox-label"><input id="offline-license" type="checkbox">My provider permits offline tile downloads</label><div class="inline-fields"><label>Min zoom<input id="offline-min" type="number" min="0" max="17" value="11"></label><label>Max zoom<input id="offline-max" type="number" min="0" max="17" value="14"></label></div><button id="offline-download" class="small-action">Download visible area (max 300 tiles)</button><button id="offline-show" class="small-action">Use downloaded basemap</button><button id="offline-delete" class="small-action">Delete downloaded trip data</button></section>`;
  document.body.append(dialog);dialog.querySelector('.dialog-close').onclick=()=>dialog.close();
  const shareControls=node('div');shareControls.innerHTML='<h3>Folder sharing</h3><label>Permission<select id="folder-share-permission"><option value="view">View only</option><option value="contribute">View and contribute new bookmarks</option></select></label><button id="share-folder" class="small-action">Share selected folder</button><p class="helper">Links expire after 30 days, and can be revoked here.</p><label>New sharing link<input id="new-share-link" readonly></label><div id="share-grants"></div>';dialog.querySelector('[data-tool-pane="content"]').append(shareControls);
  async function share(scope,permission='view'){try{const result=await api('shares','POST',{scope,permission}),url=location.origin+'/share.html#'+result.token;$('new-share-link').value=url;try{await navigator.clipboard.writeText(url);toast('Sharing link copied.');}catch{toast('Sharing link created. Copy it from My Content → Bookmarks.');}await shareList();}catch(e){toast(e.message);}}
  async function shareList(){try{const grants=await api('shares');$('share-grants').replaceChildren();for(const grant of grants){const row=node('div',undefined,'library-card');row.append(node('p',`${grant.scope.folder||grant.scope.kind+' / '+grant.scope.id} · ${grant.permission} · expires ${new Date(grant.expires).toLocaleDateString()}`),button('Revoke link',async()=>{try{await api('shares/'+grant.id,'DELETE');}catch{return toast('Link not revoked.');}await shareList();toast('Sharing access revoked.');}));$('share-grants').append(row);}}catch{}}
  $('share-folder').onclick=async e=>{const b=e.currentTarget;if(b.disabled)return;const folder=$('content-folder').value;if(!folder)return toast('Select a named folder first.');b.disabled=true;try{await share({folder},$('folder-share-permission').value);}finally{b.disabled=false;}};
  const folderControls=node('div');folderControls.innerHTML='<h3>Organize folders</h3><label>New folder name<input id="folder-new-name" maxlength="120" placeholder="Rename the selected folder"></label><button id="folder-rename" class="small-action">Rename folder</button><button id="folder-remove" class="small-action">Remove folder; keep its items</button><p class="helper">Removing a folder unfiles its content and revokes that folder’s sharing links. All items are kept.</p>';dialog.querySelector('[data-tool-pane="content"]').append(folderControls);
  // The rename stamps a new version on every record in the folder. The open draft may adopt that version only if the
  // server copy it renames is the very version the draft was based on; otherwise Save must still report the conflict.
  async function changeFolder(newName){const name=$('content-folder').value;if(!name)return toast('Select a named folder first.');
    if(!newName&&!await askDelete(name,'Its items are kept without a folder. Its sharing links are revoked.'))return;
    try{const draft=getDoc();let baseline=false;if(draft.id&&draft.updatedAt){try{const server=await api('routes/'+draft.id);baseline=server.updatedAt===draft.updatedAt&&(server.folder||'')===name;}catch{}}await api('folders','PATCH',{name,newName});rememberFolder(name,newName);if(getDoc().folder===name){getDoc().folder=newName;ctx.saveDraft();}await ctx.refreshLibrary();{const d=getDoc(),fresh=d.id&&getRoutes().find(r=>r.id===d.id);if(baseline&&d===draft&&fresh&&(fresh.folder||'')===newName){d.updatedAt=fresh.updatedAt;ctx.saveDraft();}}await refresh();toast(newName?'Folder renamed.':'Folder removed; its items are kept.');}catch(e){toast(e.message);}}
  $('folder-rename').onclick=()=>{const value=$('folder-new-name').value.trim();if(!value)return toast('Enter a new folder name.');changeFolder(value);};$('folder-remove').onclick=()=>changeFolder('');
  dialog.querySelectorAll('[data-tool-tab]').forEach(b=>b.onclick=()=>{dialog.querySelectorAll('[data-tool-pane]').forEach(s=>s.hidden=s.dataset.toolPane!==b.dataset.toolTab);dialog.querySelectorAll('[data-tool-tab]').forEach(t=>t.classList.toggle('selected',t===b));});
  const status=node('div',undefined,'drawing-banner');status.hidden=true;document.querySelector('.map-shell').append(status);
  // Placing points with a finger: dragging a point, or holding the map, shows a magnifier. After a hold the lens follows
  // the finger (the map stays still) and lifting it places the point under the crosshair.
  const lens=loupe(map._ml,()=>points);let drawingMenu=null,touch=false,touchId=null,endAim=null;
  let lastDrawingDrop=-Infinity;
  map.getContainer().addEventListener('pointerdown',e=>{touch=e.pointerType!=='mouse';touchId=touch&&e.isPrimary?e.pointerId:null;},true);
  function aim(start){if(endAim||touchId===null)return;const id=touchId;map.dragging.disable();
    const box=map.getContainer().getBoundingClientRect(),events=new AbortController(),opts={capture:true,signal:events.signal};let at=start;lens.show(at);
    endAim=()=>{events.abort();endAim=null;touchId=null;lens.hide();map.dragging.enable();suppressHoldClick();};
    addEventListener('pointerdown',e=>{if(e.pointerId!==id)endAim();},opts);
    addEventListener('pointermove',e=>{if(e.pointerId!==id)return;at={x:e.clientX-box.left,y:e.clientY-box.top};lens.show(at);},opts);
    addEventListener('pointercancel',e=>{if(e.pointerId===id)endAim();},opts);
    addEventListener('pointerup',e=>{if(e.pointerId!==id)return;endAim();if(active){const p=map.containerPointToLatLng(at);place({lat:p.lat,lng:p.lng});}},opts);}
  // A new bookmark is saved where it is placed (like a dropped pin); its editor then saves each change as it is made.
  // Moving an existing bookmark still waits for Save.
  function place(p){if(active==='waypoint')points=[p];else points.push(p);updateDrawing();
    if(active!=='waypoint')return;
    if(geometryEditing)return openMarkup({...geometryEditing,type:'waypoint',points:[p]});
    cancelDrawing();
    const item={id:crypto.randomUUID(),type:'waypoint',name:defaultName('waypoint'),points:[{lat:p.lat,lng:p.lng}],icon:bookmarkIconId(),folder:'',notes:'',color:'#274e3c',weight:4,dashed:false,photo:'',pending:true};
    markups.push(item);contentRender();openMarkup(item);
    saveMarkup(item).then(saved=>window.dispatchEvent(new CustomEvent('waypoint-updated',{detail:{item:saved}})))
      .catch(e=>{markups=markups.filter(m=>m.id!==item.id);contentRender();if(editing?.id===item.id)edit.close();toast('Bookmark not saved: '+e.message);});}
  function cancelDrawing(){drawingMenu?.remove();drawingMenu=null;endAim?.();lens.hide();map.getContainer().classList.remove('placing-tool');active=null;points=[];geometryEditing=null;map.dragging.enable();temporary.clearLayers();terrain.setOverlay('drawing',null);status.hidden=true;contentRender();}
  function begin(type){cancelDrawing();active=type;map.getContainer().classList.add('placing-tool');dialog.close();panel(false);updateDrawing();toast(type==='waypoint'?'Tap the map to place a bookmark.':touchDevice()?'Tap points on the map, then Finish. Hold the map or drag a point to see a magnifier.':'Click points on the map, then Finish.');}
  function updateDrawing(){
    const remaining=({waypoint:1,line:2,area:3}[active])-points.length;
    const outline=active==='area'&&points.length>2?[...points,points[0]]:points;
    terrain.setOverlay('drawing',{lines:[{coords:outline.map(p=>[p.lng,p.lat]),color:'#a96b36',width:4}],
      markers:points.map((p,i)=>({...p,key:i,drop:at=>{lastDrawingDrop=performance.now();points[i]=at;updateDrawing();},make:()=>{
        const b=node('button',String(i+1),'checkpoint-marker');b.type='button';b.setAttribute('aria-label',say(`Drawing point ${i+1}. Drag to move or tap to remove.`));
        b.onclick=async e=>{e.stopPropagation();if(performance.now()-lastDrawingDrop<300)return;
          if(await ask({title:'Remove this point?',confirm:'Remove'})){points.splice(i,1);updateDrawing();}};return b;}}))});
    drawingMenu?.remove();drawingMenu=null;temporary.clearLayers();if(points.length>1)(active==='area'?L.polygon(points,{color:'#a96b36'}):L.polyline(points,{color:'#a96b36'})).addTo(temporary);points.forEach((p,i)=>{
      // While a point is dragged, a dashed ghost of the line follows it, so you see the shape before dropping it.
      let ghost=null;const shape=at=>{const g=points.slice();g[i]=at;return active==='area'?[...g,g[0]]:g;};
      // A finger-sized (44 px) invisible target around the small dot, as for route points: a near miss grabs the point, not the map.
      const marker=L.marker(p,{draggable:true,icon:L.divIcon({className:'route-point-hit measure-point',html:'<span class="route-point"></span>',iconSize:[44,44],iconAnchor:[22,22]})}).addTo(temporary);
      const move=at=>{if(!at){ghost?.remove();ghost=null;return;}if(points.length<2)return;
        if(!ghost)ghost=L.polyline(shape(at),{color:'#a96b36',weight:3,opacity:.75,dashArray:'6 6',interactive:false}).addTo(temporary);else ghost.setLatLngs(shape(at));};
      const drop=at=>{points[i]=at;updateDrawing();};
      marker.on('drag',e=>move(e.latlng)).on('dragend',e=>drop(e.target.getLatLng()));
      holdMapPoint(map,marker,p,()=>({lens,move,drop}));
      marker.on('click',()=>{const box=node('div',undefined,'point-menu');box.append(button('Remove point',()=>{points.splice(i,1);updateDrawing();},'pm-action'));
        drawingMenu=L.popup().setLatLng(p).setContent(box).openOn(map);});});
    status.replaceChildren(node('span',`${active==='area'?'Area':active==='line'?'Measure':'Bookmark'} · ${active==='area'?formatArea(polygonArea(points)):formatDistance(distance(points))}`),iconButton('Undo','<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',()=>{points.pop();updateDrawing();}),iconButton('Finish','<path d="M5 12.5l4.5 4.5L19 7.5"/>',()=>{if(remaining>0)return;openMarkup({...geometryEditing,type:active,points:points.map(p=>({lat:p.lat,lng:p.lng}))});}),iconButton('Cancel','<path d="M6 6l12 12M18 6 6 18"/>',cancelDrawing));const [undo,finish]=status.querySelectorAll('button');
    availability(undo,points.length?'':'Add a point to undo it.');
    availability(finish,remaining>0?`Add ${remaining} more point${remaining===1?'':'s'} to finish.`:'');finish.classList.toggle('finish',!finish.disabled);status.hidden=false;}
  const edit=node('dialog',undefined,'markup-dialog');edit.id='markup-dialog';edit.innerHTML=`<button class="dialog-close icon" aria-label="Close editor">×</button><h2 id="markup-title">Save bookmark</h2><form id="markup-form"><label>Name<input id="markup-name" maxlength="120" required></label><label>Folder<select id="markup-folder"></select></label><label>Notes<textarea id="markup-notes" maxlength="8000"></textarea></label><div class="inline-fields"><label>Color<input id="markup-color" type="color" value="#a96b36"></label><label>Line width<input id="markup-weight" type="number" min="1" max="12" value="4"></label></div><fieldset class="bookmark-picker"><legend>Trail icon</legend><div id="markup-icon" role="radiogroup" aria-label="Trail icon"></div></fieldset><label class="checkbox-label"><input type="checkbox" id="markup-dashed">Dashed outline</label><label>Photo<input type="file" id="markup-photo" accept="image/jpeg,image/png,image/webp"></label><img id="markup-preview" alt="Attached photo" hidden><button id="markup-photo-remove" type="button" class="small-action">Remove photo</button><button type="submit" class="primary full">Save</button><p id="markup-save-hint" class="helper"></p><p id="markup-error" class="error" role="alert"></p></form>`;document.body.append(edit);
  edit.querySelector('.dialog-close').onclick=()=>edit.close();
  const markupForm=$('markup-form'),markupSave=markupForm.querySelector('[type="submit"]');let photoRequest=0,initialFields,readingPhoto=false,savingMarkup=false;
  const picker=$('markup-icon');
  for(const [id,[label]] of Object.entries(bookmarkIcons)){
    const option=node('label');
    option.title=label;
    const radio=node('input');radio.type='radio';radio.name='trail-icon';radio.value=id;radio.setAttribute('aria-label',label);
    const icon=node('span');icon.innerHTML=bookmarkIcon(id);
    option.append(radio,icon);picker.append(option);
  }
  function lockForm(locked){for(const field of markupForm.elements)field.disabled=locked;}
  // The folder is chosen from the folders already in use, or made with "New folder…" (no free-text field to mistype).
  // A folder made there is remembered on this device, so it is still offered if that editor closes without saving.
  const madeKey=storageKey('made-folders');
  const madeFolders=()=>{try{const list=JSON.parse(localStorage.getItem(madeKey)||'[]');return Array.isArray(list)?list.filter(f=>typeof f==='string'):[];}catch{return [];}};
  const rememberFolder=(name,newName)=>{try{const kept=madeFolders().filter(f=>f!==name&&f!==newName);if(newName)kept.push(newName);localStorage.setItem(madeKey,JSON.stringify(kept.slice(-50)));}catch{}};
  const folderNames=(current='',items=markups)=>[...new Set([...items,...getRoutes(),...getActivities()].map(d=>d.folder).concat(madeFolders(),current).filter(Boolean))].sort((a,b)=>a.localeCompare(b));
  function folderPicker(pick,current){pick.dataset.folder=current;pick.replaceChildren(new Option('No folder',''),...folderNames(current).map(f=>new Option(f,f)),new Option('＋ New folder…','\u0000new'));pick.value=current;}
  for(const pick of [$('markup-folder'),$('route-folder')])pick.onchange=async()=>{
    const route=pick===$('route-folder')?getDoc():null,current=route?route.folder:pick.dataset.folder;
    if(route?.canSuggest)return;
    let name=pick.value;if(name==='\u0000new'){
      name=(await ask({title:'New folder',message:'Name the new folder.',confirm:'Create',input:{value:''}}))?.slice(0,120);
      if(name)rememberFolder('',name);
      if(route&&(route!==getDoc()||route.canSuggest))return;folderPicker(pick,name||current||'');if(!name)return;}
    pick.dataset.folder=name;if(route){route.folder=name;ctx.saveDraft();}else{paintMarkup();scheduleAutosave(0);}};
  const markupFields=()=>({name:$('markup-name').value.trim(),folder:$('markup-folder').value,notes:$('markup-notes').value.trim(),color:$('markup-color').value,weight:Number($('markup-weight').value),icon:markupForm.elements['trail-icon'].value,dashed:$('markup-dashed').checked,photo});
  function markupPatch(){
    const fields=markupFields();
    if(!editing.updatedAt&&!editing.pending&&!editing.queued)return fields;
    const patch=Object.fromEntries(Object.entries(fields).filter(([k,v])=>v!==initialFields[k]));
    if(geometryEditing?.id===editing.id){
      const before=geometryEditing.points,after=editing.points;
      if(before.length!==after.length||after.some((p,i)=>p.lat!==before[i].lat||p.lng!==before[i].lng))patch.points=after;
    }
    return patch;
  }
  function paintMarkup(){
    if(!editing)return;
    const count=editing.points?.length||0,minimum={waypoint:1,line:2,area:3}[editing.type];
    const reason=savingMarkup?'Saving…':readingPhoto?'Preparing photo…':count<minimum||count>5000||editing.type==='waypoint'&&count!==1?'Adjust the points to form a valid shape.':!markupFields().name?'Enter a name.':
      !markupForm.checkValidity()?'Check the bookmark fields.':!Object.keys(markupPatch()).length?'Change a field or move a point to save.':'';
    const auto=autosaves();markupSave.hidden=auto;
    availability(markupSave,reason,'Save');markupSave.classList.toggle('primary',!reason);markupSave.classList.toggle('secondary',!!reason);
    $('markup-save-hint').textContent=auto?(savingMarkup?'Saving…':reason&&reason!=='Change a field or move a point to save.'?say(reason):initialFields&&edited?'Saved':''):say(reason);
  }
  markupForm.addEventListener('input',paintMarkup);markupForm.addEventListener('change',paintMarkup);
  // A bookmark, line or area that already exists saves as it is edited: a choice (icon, folder, colour, outline,
  // photo) at once, typing a moment after it stops, and anything left when the editor closes. A new shape, or one
  // whose points are being moved, is still saved with Save.
  const AUTOSAVE_TYPING=600;
  let edited=false;
  let autosaveTimer,autosaving=null,autosaveAgain=false;
  const autosaves=()=>!!editing&&!!(editing.updatedAt||editing.pending||editing.queued)&&geometryEditing?.id!==editing.id;
  function scheduleAutosave(delay){if(!autosaves())return;clearTimeout(autosaveTimer);autosaveTimer=setTimeout(autosave,delay);}
  async function autosave(){
    clearTimeout(autosaveTimer);
    if(!autosaves())return;
    if(autosaving){autosaveAgain=true;return autosaving;}
    if(readingPhoto||$('markup-folder').value==='\u0000new'||!markupFields().name||!markupForm.checkValidity())return;
    const original=editing,patch=markupPatch();if(!Object.keys(patch).length)return;
    savingMarkup=true;paintMarkup();
    autosaving=(async()=>{
      try{const saved=await saveMarkup(original,patch);
        if(editing===original){edited=true;Object.assign(initialFields,Object.fromEntries(Object.entries(patch).filter(([k])=>k in initialFields)));
          editing.updatedAt=saved.updatedAt;editing.queued=saved.queued;$('markup-error').textContent='';}
        const item=markups.find(m=>m.id===saved.id);if(item?.type==='waypoint')window.dispatchEvent(new CustomEvent('waypoint-updated',{detail:{item}}));
      }catch(e){if(editing===original)$('markup-error').textContent=e.message;}
      finally{autosaving=null;if(editing===original){savingMarkup=false;paintMarkup();}
        if(autosaveAgain){autosaveAgain=false;autosave();}}
    })();
    return autosaving;
  }
  // Typing, and dragging through colours, wait for a pause; a choice saves at once.
  markupForm.addEventListener('input',e=>scheduleAutosave(e.target.matches('#markup-name,#markup-notes,#markup-weight,#markup-color')?AUTOSAVE_TYPING:0));
  markupForm.addEventListener('change',e=>{if(e.target.id!=='markup-photo')scheduleAutosave(0);});
  edit.addEventListener('close',()=>{if(autosaves())autosave();});
  const stamp=d=>`${d.toLocaleDateString([],{month:'2-digit',day:'2-digit',year:'2-digit'})} ${d.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',hour12:false})}`;
  const markupLabel=type=>({waypoint:'Bookmark',line:'Line',area:'Area'})[type];
  const defaultName=type=>markupLabel(type)+' '+stamp(new Date());
  function openMarkup(value){clearTimeout(autosaveTimer);edited=false;photoRequest++;readingPhoto=savingMarkup=false;lockForm(false);editing=structuredClone(value);photo=value.photo||'';$('markup-title').textContent=(value.updatedAt||value.pending||value.queued?'Edit ':'Save ')+markupLabel(value.type).toLowerCase();$('markup-name').value=value.name||defaultName(value.type);folderPicker($('markup-folder'),value.folder||'');$('markup-notes').value=value.notes||'';$('markup-color').value=value.color||'#a96b36';$('markup-weight').value=value.weight||4;markupForm.elements['trail-icon'].value=bookmarkIconId(value.icon);picker.parentElement.hidden=value.type!=='waypoint';$('markup-dashed').checked=!!value.dashed;$('markup-photo').value='';$('markup-error').textContent='';photoPreview();initialFields=markupFields();paintMarkup();edit.showModal();repaintPins();}
  function beginGeometry(item){begin(item.type);geometryEditing=structuredClone(item);points=item.points.map(p=>({lat:p.lat,lng:p.lng}));markupLayer.eachLayer(layer=>{if(layer.options.markupId===item.id)markupLayer.removeLayer(layer);});updateDrawing();toast('Move vertices or add points, then Finish and Save.');}
  function photoPreview(){$('markup-preview').hidden=!photo;if(photo)$('markup-preview').src=photo;else $('markup-preview').removeAttribute('src');}
  $('markup-photo-remove').onclick=()=>{photoRequest++;readingPhoto=false;photo='';photoPreview();paintMarkup();scheduleAutosave(0);};
  $('markup-photo').onchange=async e=>{const request=++photoRequest,file=e.target.files[0];readingPhoto=!!file;paintMarkup();if(!file)return;
    try{if(!['image/jpeg','image/png','image/webp'].includes(file.type)||file.size>20000000)throw Error('Choose an image under 20 MB.');
      const bitmap=await createImageBitmap(file);try{if(request!==photoRequest||!edit.open)return;
        const scale=Math.min(1,1200/Math.max(bitmap.width,bitmap.height)),canvas=document.createElement('canvas');canvas.width=bitmap.width*scale;canvas.height=bitmap.height*scale;
        canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);const resized=canvas.toDataURL('image/jpeg',.8);if(resized.length>2800000)throw Error('Photo is too large after resizing.');
        photo=resized;photoPreview();$('markup-error').textContent='';}finally{bitmap.close();}
    }catch(e){if(request===photoRequest)$('markup-error').textContent=e.message;}finally{if(request===photoRequest){readingPhoto=false;paintMarkup();scheduleAutosave(0);}}};
  markupForm.onsubmit=async e=>{e.preventDefault();paintMarkup();if(markupSave.disabled)return;const original=editing,patch=markupPatch();savingMarkup=true;lockForm(true);paintMarkup();
    try{
      editing.id||=crypto.randomUUID();const saved=await saveMarkup(editing,patch);if(edit.open&&editing===original){edit.close();cancelDrawing();}await refresh();toast(markupLabel(saved.type)+' saved.');const item=markups.find(m=>m.id===saved.id);if(item?.type==='waypoint')window.dispatchEvent(new CustomEvent('waypoint-updated',{detail:{item}}));
    }catch(e){if(editing===original)$('markup-error').textContent=e.message;}finally{if(editing===original){savingMarkup=false;lockForm(false);paintMarkup();}}};
  // Right-click (long-press on touch) menu for a map point, shared by the flat map and the 3D view.
  // Drop bookmark is one tap: the pin and its page appear at once and the save finishes in the background.
  const showWaypoint=item=>window.dispatchEvent(new CustomEvent('open-waypoint',{detail:{item}}));
  let selectedBookmark=null;
  const repaintPins=()=>terrain.view3D?.scene?.triggerRepaint();
  function selectBookmark(id){if(selectedBookmark!==id){selectedBookmark=id;repaintPins();}}
  edit.addEventListener('close',repaintPins);
  function makeBookmarkPins(scene,getLens,GroundMarker){
    return bookmarkPins(GroundMarker||Marker,scene,getLens,showWaypoint,moveBookmark,
      item=>item.id===selectedBookmark||edit.open&&item.id===editing?.id);
  }
  let bookmarkLens;
  const renderPins=makeBookmarkPins(flat,()=>bookmarkLens??=loupe(flat));
  const moving=new Map();
  const undoChanged="Can't undo; the bookmark changed";
  const samePoint=(a,b)=>a.lat===b.lat&&a.lng===b.lng;
  async function moveBookmark(item,at,undo=false){
    const current=markups.find(m=>m.id===item.id);
    if(!current||!movableBookmark(current)){if(undo)toast(undoChanged);return;}
    const from=moving.get(item.id)||current.points[0];
    if(undo&&!samePoint(item.points[0],from))return toast(undoChanged);
    if(samePoint(at,from))return;
    moving.set(item.id,at);contentRender();
    if(!undo)toast('Moved ·',()=>moveBookmark({...item,points:[at]},from,true));
    try{
      const saved=await saveMarkup(current,{points:[at]},undo?from:null);
      if(moving.get(item.id)!==at)return;
      moving.delete(item.id);
      window.dispatchEvent(new CustomEvent('waypoint-updated',{detail:{item:saved}}));
      
    }catch(e){if(moving.get(item.id)===at)moving.delete(item.id);contentRender();
      toast(undo&&(e.status===404||e.status===409&&!accountChanged(e))?undoChanged:e.message);}
  }
  const markupWrites=new Map(),deletedMarkups=new Set();let markupRevision=0,markupGeneration=0;
  function queueMarkup(id,write){markupRevision++;
    const run=(markupWrites.get(id)||Promise.resolve()).catch(()=>{}).then(write).finally(()=>{if(markupWrites.get(id)===run)markupWrites.delete(id);});
    markupWrites.set(id,run);return run;}
  function markupChanged(){offline.saveJSON('markups',markups).catch(()=>{});syncFolders();contentRender();}
  function saveMarkup(item,patch={},undoFrom=null){return queueMarkup(item.id,async()=>{
    const latest=markups.find(m=>m.id===item.id);
    if(undoFrom&&(!latest||!movableBookmark(latest)||!samePoint(latest.points[0],undoFrom)))throw Error(undoChanged);
    if(deletedMarkups.has(item.id)||item.pending&&!markups.some(m=>m.id===item.id))throw Error('This '+markupLabel(item.type).toLowerCase()+' was deleted.');
    const base=latest&&(latest.updatedAt||'')>=(item.updatedAt||'')?latest:item;
    let saved;
    if(base.type==='waypoint'){
      const write=bookmarkWrite(base,patch);
      if(!base.queued&&navigator.onLine){
        try{saved=await sendBookmark(write,api,account);}
        catch(e){if(!unreachable(e))throw e;}
      }
      if(!saved){
        await offline.updateBookmarkWrites(writes=>[...writes,write]);
        saved={...write.original,...patch,queued:true};
        scheduleBookmarkSync();
      }
    }else saved=await api('markups/'+item.id,'PUT',{...base,...patch,...(base.updatedAt?{baseUpdatedAt:base.updatedAt}:{})});
    const i=markups.findIndex(m=>m.id===item.id);if(i<0)markups.push(saved);else markups[i]=saved;
    markupChanged();return saved;});}
  const account=bookmarkAccount(login);
  const unreachable=e=>e instanceof TypeError||e.status>=500;
  let syncTimer,replay;
  function scheduleBookmarkSync(delay=1500){
    clearTimeout(syncTimer);
    if(navigator.onLine)syncTimer=setTimeout(()=>refresh().catch(()=>{}),typeof delay==='number'?delay:1500);
  }
  window.addEventListener('online',scheduleBookmarkSync);
  window.addEventListener('server-recovered',scheduleBookmarkSync);
  function deleteMarkup(id){return queueMarkup(id,async()=>{await api('markups/'+id,'DELETE',undefined,account);await offline.updateBookmarkWrites(all=>all.filter(w=>w.id!==id));deletedMarkups.add(id);
    markups=markups.filter(m=>m.id!==id);markupChanged();});}
  async function dropWaypoint(p,poi){const item={id:crypto.randomUUID(),type:'waypoint',name:poi?.name||defaultName('waypoint'),points:[{lat:p.lat,lng:p.lng}],icon:bookmarkIconId(poi?.icon),folder:'',notes:'',color:'#274e3c',weight:4,dashed:false,photo:'',pending:true};
    markups.push(item);contentRender();showWaypoint(item);
    try{const saved=await saveMarkup(item);window.dispatchEvent(new CustomEvent('waypoint-updated',{detail:{item:saved}}));}
    catch(e){markups=markups.filter(m=>m.id!==item.id);contentRender();window.dispatchEvent(new CustomEvent('waypoint-gone',{detail:{id:item.id}}));toast('Bookmark not saved: '+e.message);}}
  const ICON={flag:'<path d="M5 21V4.5"/><path d="M5 4.5h11l-2.2 4 2.2 4H5"/>',bookmark:'<path d="M6 3.5h12V21l-6-4.5L6 21z"/>',go:'<path d="M12 3 20 20l-8-4.2L4 20z"/>'};
  const icon=name=>`<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICON[name]}</svg>`;
  let activePoiMenu;
  function pointMenu(p,close,poi){const content=node('div',undefined,'point-menu forecast-menu');
    // Icons only (named for screen readers and on hover): a bookmark, and a waypoint on the route while you edit one.
    const action=(name,label,title,fn)=>{const b=node('button',undefined,'pm-action icon-only');b.type='button';b.innerHTML=icon(name);b.setAttribute('aria-label',label);b.title=title;b.onclick=()=>{close();fn();};return b;};
    const drop=action('bookmark',poi?`Bookmark ${poi.name}`:'Drop bookmark',poi?`Bookmark ${poi.name}`:'Drop a bookmark here',()=>dropWaypoint(p,poi));drop.className='pm-bookmark';// top right, beside the coordinates
    // Driving directions only at a trailhead (the open route's start): to the closest road a car can reach.
    const trailhead=ctx.trailheadNear?.(p),directions=trailhead?node('button',undefined,'pm-action'):null;
    if(directions){directions.type='button';directions.innerHTML=icon('go');directions.append('Driving directions to the trailhead');directions.onclick=()=>{close();ctx.driveTo(trailhead);};}
    const route=ctx.waypointTarget?.(),add=route?action('flag','Add waypoint here',`Add a waypoint here to “${route}”`,()=>ctx.addWaypointAt(p)):null;
    // Other parts add their own icon actions here (a group hike's regroup point): {icon (SVG markup), label, title, fn}.
    const extra=[];window.dispatchEvent(new CustomEvent('point-menu',{detail:{p,add:a=>extra.push(a)}}));
    const more=extra.map(a=>{const b=node('button',undefined,'pm-action icon-only'+(a.className?' '+a.className:''));b.type='button';b.innerHTML=a.icon;b.setAttribute('aria-label',a.label);b.title=a.title||a.label;b.onclick=()=>{close();a.fn();};return b;});
    const row=pointMenuRow([add,...more],()=>node('div',undefined,'pm-row'));
    activePoiMenu?.abort();activePoiMenu=null;
    if(poi){
      const control=activePoiMenu=new AbortController();
      content.addEventListener('popup-closed',()=>{if(activePoiMenu===control){control.abort();activePoiMenu=null;}},{once:true});
      content.append(node('p',poi.name,'pm-title pm-poi'),drop,poiMenu({poi,api,signal:control.signal,weather:ctx.poiForecast,
        actions:row,open:(data,forecast)=>{
          activePoiMenu=null;
          window.dispatchEvent(new CustomEvent('open-poi',{detail:{poi,data,forecast,control}}));close();
        }}));
      return content;
    }
    content.append(drop,ctx.forecastAt(p,close),...(row?[row]:[]),...(directions?[directions]:[]));
    // Distance from the start of the route you are planning, when it is nearby.
    const first=getDoc().points[0];if(first&&distance([first,p])<50000)content.append(node('p',`${formatDistance(distance([first,p]))} · ${bearing(first,p).toFixed(0)}° from route start`,'pm-meta'));
    return content;}
  map.on('contextmenu',e=>{if(active&&touch)return aim(e.containerPoint);if(touch)suppressHoldClick();const p={lat:e.latlng.lat,lng:e.latlng.lng};L.popup().setLatLng(e.latlng).setContent(pointMenu(p,()=>map.closePopup())).openOn(map);});
  // The 3D view asks for the same menu and shows it in its own popup.
  window.addEventListener('map-context',e=>{const {lat,lng,show,poi}=e.detail;show(close=>pointMenu({lat,lng},close,poi));});
  // A tap on a named point of interest on the flat map (a peak, a campsite): its menu, ready to bookmark it by name.
  function poiTap(e){const poi=poiAt(map._ml,e.containerPoint.x,e.containerPoint.y);if(!poi)return false;const at=L.latLng(poi.lat,poi.lng);
    L.popup().setLatLng(at).setContent(pointMenu({lat:poi.lat,lng:poi.lng},()=>map.closePopup(),poi)).openOn(map);return true;}
  const routeTools=$('route-tool-buttons');
  // Route links live in the pane's one Share button (shell.js sharePanel): a view-only public link, or the private link.
  const routeLinks={
    async publicLink(){const d=getDoc();if(!d.id)return toast('Save the route first.');await share({kind:'routes',id:d.id});},
    async privateLink(){const d=getDoc();if(!d.id)return toast('Save this route before copying its link.');
      try{await navigator.clipboard.writeText(`${location.origin}/?route=${encodeURIComponent(d.id)}`);toast('Private link copied. The recipient must be signed in to this server.');}catch{toast('Clipboard access unavailable. Use GPX or GeoJSON export.');}}};
  const closeLoop=button('↺ Close the loop',()=>{if(ctx.closeLoopReason())return;dialog.close();closeRoute();});
  routeTools.append(closeLoop,button('▤ Print map & route',()=>{dialog.close();window.print();}));
  function contentRender(){
    $('markup-count').textContent=markups.length;
    const selected=$('content-folder').value,query=$('content-search').value.toLowerCase();markupLayer.clearLayers();$('content-items').replaceChildren();
    const filtered=markups.filter(m=>(!selected||m.folder===selected)&&`${m.name} ${m.notes}`.toLowerCase().includes(query));
    const visible=filtered.map(m=>moving.has(m.id)?{...m,points:[moving.get(m.id)]}:m);
    renderPins(visible);terrain.setMarkups(visible);
    for(const item of filtered){
      let shape;
      if(item.type!=='waypoint'){
        const options={color:item.color,weight:item.weight,dashArray:item.dashed?'8 5':null,fillOpacity:.2};
        shape=item.type==='area'?L.polygon(item.points,options):L.polyline(item.points,options);
        const popup=node('div');popup.append(node('b',item.name),node('p',item.notes||''));
        if(item.photo){const image=node('img');image.src=item.photo;image.alt=item.name;image.style.maxWidth='200px';popup.append(image);}
        popup.append(button('Edit',()=>{map.closePopup();openMarkup(item);}));
        shape.options.markupId=item.id;shape.bindPopup(popup);if(!item.hidden)shape.addTo(markupLayer);
      }
      // One compact row per item (like the route and track lists): tap opens it; ⋯ holds the rest.
      const show=()=>{fit(item.points);if(item.type==='waypoint')showWaypoint(item);else{dialog.close();panel(false);if(!item.hidden)shape.openPopup();}};
      const glyph=item.type==='waypoint'?undefined:item.type==='area'?'⬠':'⟋';
      const detail=item.type==='area'?formatArea(item.area||0):item.type==='line'?formatDistance(item.distance||0):(item.folder||coords(item.points[0]));
      const row=node('div',undefined,'list-row markup-row'+(item.hidden?' is-hidden':''));
      const open=node('button',undefined,'markup-open');open.type='button';open.onclick=show;
      const badge=node('span',glyph,'markup-glyph');if(item.type==='waypoint')badge.innerHTML=bookmarkIcon(item.icon);badge.style.background=item.color||'#274e3c';
      const text=node('span',undefined,'row-text');text.append(node('b',item.name),node('small',[detail,item.hidden?'hidden on map':''].filter(Boolean).join(' · ')));
      open.append(badge,text);
      const more=node('button','⋯','markup-more');more.type='button';more.setAttribute('aria-label','More for '+item.name);more.setAttribute('aria-haspopup','menu');
      const menu=node('div',undefined,'markup-menu');menu.hidden=true;menu.setAttribute('role','menu');
      const act=(label,fn,cls)=>{const b=node('button',label,cls);b.type='button';b.setAttribute('role','menuitem');b.onclick=()=>{menu.hidden=true;fn();};return b;};
      menu.append(act('Edit',()=>openMarkup(item)));
      if(item.type!=='waypoint')menu.append(act('Edit shape',()=>beginGeometry(item)));
      else if(movableBookmark(item)&&!item.hidden)menu.append(act('Move',()=>{dialog.close();panel(false);fit(item.points);toast('Hold the bookmark, drag, then release to save.');}));
      menu.append(
        act(item.hidden?'Show on map':'Hide on map',async()=>{try{await saveMarkup(item,{hidden:!item.hidden});}catch(e){toast(e.message);}}),
        act('Delete',async()=>{if(!await askDelete(item.name))return;try{await deleteMarkup(item.id);await refresh();}catch(e){toast(e.message);}},'danger'));
      more.onclick=e=>{e.stopPropagation();const opening=menu.hidden;document.querySelectorAll('.markup-menu').forEach(m=>{m.hidden=true;});menu.hidden=!opening;};
      row.append(open,more,menu);$('content-items').append(row);
    }
    if(!$('content-items').children.length)$('content-items').append(node('p',markups.length?'Nothing matches.':'No bookmarks yet. Use the bookmark or area icon at the top right of the map to make one.','helper'));
  }
  $('content-folder').onchange=contentRender;$('content-search').oninput=contentRender;
  async function refresh(){const generation=++markupGeneration,syncIds=new Set();let online=navigator.onLine,attemptedReplay=false;
    // Replay in order, then reload the authoritative versions. A concurrent edit
    // invalidates the list request and its pending-write snapshot together.
    for(;;){
      while(markupWrites.size)await Promise.allSettled(markupWrites.values());
      if(generation!==markupGeneration)return;
      const revision=markupRevision,writes=await offline.getJSON('bookmark-writes').catch(()=>[])||[];
      if(generation!==markupGeneration)return;
      if(revision!==markupRevision)continue;
      if(online&&writes.length&&!attemptedReplay){
        attemptedReplay=true;
        for(const w of writes)syncIds.add(w.id);
        const error=await (replay??=replayBookmarks(writes,{api,account,queueMarkup,offline,toast}).finally(()=>{replay=null;}));
        if(error&&unreachable(error))scheduleBookmarkSync(15000);
        continue;
      }
      let list;
      if(online){
        try{list=localBookmarks(await api('markups','GET',undefined,account),writes);}
        catch(e){if(!unreachable(e))throw e;online=false;continue;}
      }else list=localBookmarks(await offline.getJSON('markups')||[],writes);
      if(generation!==markupGeneration)return;
      if(revision!==markupRevision)continue;
      markups=list;if(online)await offline.saveJSON('markups',list).catch(()=>{});break;
    }
    if(generation!==markupGeneration)return;
    syncFolders();contentRender();shareList();
    for(const id of syncIds){
      const item=markups.find(m=>m.id===id);
      window.dispatchEvent(new CustomEvent(item?'waypoint-updated':'waypoint-gone',{detail:{id,item}}));
    }
  }
  function syncFolders(){const filter=$('content-folder'),previous=filter.value,names=folderNames();
    filter.replaceChildren(new Option('All folders',''),...names.map(f=>new Option(f,f)));filter.value=names.includes(previous)?previous:'';
    filter.closest('label').hidden=!names.length;folderPicker($('route-folder'),getDoc().folder||'');return filter.value!==previous;}
  window.addEventListener('librarychange',()=>{if(syncFolders())contentRender();});
  function syncRouteFields(){const d=getDoc(),pick=$('route-folder');
    availability(closeLoop,ctx.closeLoopReason(),'Close the loop');
    const reason=d.canSuggest?'Only the route owner or an editor can change this.':'';
    for(const id of ['route-notes','route-folder','route-color','route-weight','route-dashed'])availability($(id),reason);
    $('route-fields-hint').textContent=say(reason);$('route-fields-hint').hidden=!reason;
    if(pick.dataset.folder!==(d.folder||''))folderPicker(pick,d.folder||'');if(d.canSuggest||document.activeElement!==$('route-notes'))$('route-notes').value=d.notes||'';$('route-color').value=d.color||'#274e3c';$('route-weight').value=d.weight||4;$('route-dashed').checked=!!d.dashed;}
  for(const [id,key] of [['route-notes','notes'],['route-color','color'],['route-weight','weight'],['route-dashed','dashed']])$(id).oninput=()=>{if(getDoc().canSuggest)return;getDoc()[key]=key==='weight'?Number($(id).value):key==='dashed'?$(id).checked:$(id).value;ctx.saveDraft();if(['color','weight','dashed'].includes(key))render();};
  window.addEventListener('routechange',syncRouteFields);
  // A file chosen with My Content's Import goes to the importer for its type: GPX makes routes and tracks, GeoJSON/KML bookmarks, lines and areas.
  $('library-import').onchange=e=>{const file=e.target.files[0];if(!file)return;const gpx=/\.gpx$/i.test(file.name)||file.type.includes('gpx'),target=$(gpx?'import':'import-geojson'),dt=new DataTransfer();dt.items.add(file);target.files=dt.files;target.dispatchEvent(new Event('change'));e.target.value='';};
  // A search pick: a quick, gentle flight to the place (or a trail's whole extent). In 3D the 3D camera flies and the
  // hidden 2D map follows it when it lands; in 2D the 2D map flies.
  const flyToPlace=({lat,lng,zoom,bbox,name})=>{window.dispatchEvent(new Event('map-focus'));if(name)$('map-location').textContent=name;
    const scene=terrain.view3D?.loaded?terrain.view3D.scene:null,target=scene||flat,still=matchMedia('(prefers-reduced-motion: reduce)').matches;
    const motion={duration:still?0:1200,curve:1.3,essential:true,...(scene?{pitch:scene.getPitch(),bearing:scene.getBearing()}:{})};
    if(bbox)target.fitBounds([[bbox[0],bbox[1]],[bbox[2],bbox[3]]],{...motion,padding:innerWidth<700?{top:130,bottom:110,left:36,right:84}:{top:140,bottom:120,left:90,right:130},maxZoom:14});
    else target.flyTo({...motion,center:[lng,lat],zoom:zoom-1});};
  // What a search found, on the map until the next search or a route is opened: a trail's lines (2D and 3D) and a badge
  // at each trailhead, or one badge at a picked place. `icon` is constant SVG markup chosen from the search categories.
  // `found.open`: tapping the line or a badge opens its details (a searched trail).
  const searchLayer=L.layerGroup().addTo(map);let searchPins=[],searchOpen=null;
  window.addEventListener('line-menu-3d',e=>{if(e.detail.id==='search'&&e.detail.tap&&searchOpen){e.detail.handled=true;searchTapped=Date.now();searchOpen();}});
  // A tap on the map anywhere but the trail (2D or 3D) deselects it: its line and badge fade away (shell.js closes its
  // details on 'search-deselected'). A tap on the line or a badge opens it instead.
  let searchTapped=0,searchFading=null;
  const deselectSearch=()=>{if(searchFading!==null||(!searchPins.length&&!searchLayer.getLayers().length))return;
    const pins=searchPins,layers=searchLayer.getLayers();searchOpen=null;
    pins.forEach(m=>m.getElement()?.classList.add('leaving'));
    for(const l of layers)for(const id of l._layerIds||[])try{map._ml.setPaintProperty(id,'line-opacity',0);}catch{}
    searchFading=setTimeout(()=>{searchFading=null;searchPins=[];pins.forEach(m=>m.remove());for(const l of layers)searchLayer.removeLayer(l);terrain.setOverlay('search',null);},320);
    window.dispatchEvent(new Event('search-deselected'));};
  const tapAway=e=>{const t=e?.originalEvent?.target;if(t?.closest?.('.maplibregl-marker,.leaflet-marker-icon'))return;
    setTimeout(()=>{if(Date.now()-searchTapped>400)deselectSearch();},0);};
  map.on('click',tapAway);
  window.addEventListener('terrain-scene',e=>e.detail?.on?.('click',tapAway));
  const markSearch=found=>{clearTimeout(searchFading);searchFading=null;searchLayer.clearLayers();searchPins.forEach(m=>m.remove());searchPins=[];terrain.setOverlay('search',null);searchOpen=null;
    if(!found)return;const color='#e0662f',lines=found.lines||[],open=searchOpen=typeof found.open==='function'?found.open:null;
    for(const l of lines){const ll=l.map(([x,y])=>[y,x]);L.polyline(ll,{color:'#ffffff',weight:9,opacity:.9,interactive:false}).addTo(searchLayer);L.polyline(ll,{color,weight:5,interactive:false}).addTo(searchLayer);
      // A wide, all-but-invisible line on top: a finger-sized target.
      if(open)L.polyline(ll,{color,weight:26,opacity:.01}).on('click',()=>{searchTapped=Date.now();open();}).addTo(searchLayer);}
    // A badge with no label is just its icon (a trailhead); its name is still read out and shown on hover.
    const badge=(label,icon,title)=>{const b=document.createElement(open?'button':'span');b.className='search-badge'+(label?'':' icon-only');b.innerHTML=`<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icon}</svg>`;
      if(label)b.append(Object.assign(document.createElement('span'),{textContent:label}));b.setAttribute('aria-label',label||title||'');if(!label&&title)b.title=title;
      if(open){b.type='button';b.onclick=e=>{e.stopPropagation();searchTapped=Date.now();open();};}return b;};
    const markers=(found.badges||[]).map((p,i)=>({lat:p.lat,lng:p.lng,key:'search-'+i,active:()=>true,make:()=>badge(p.label,p.icon,p.title)}));
    searchPins=markers.map(m=>new Marker({element:m.make(),anchor:'bottom'}).setLngLat([m.lng,m.lat]).addTo(flat));
    terrain.setOverlay('search',{lines:lines.flatMap(coords=>[{coords,color:'#ffffff',width:8},{coords,color,width:5,...(open?{id:'search'}:{})}]),markers});};
  $('export-content').onclick=()=>download('route-crafter-content.geojson',toGeoJSON([...getRoutes(),...getActivities(),...markups]),'application/geo+json');$('export-content').after(button('Export all content as KML',()=>download('route-crafter-content.kml',exportKML([...getRoutes(),...getActivities(),...markups]),'application/vnd.google-earth.kml+xml')));
  // (A file that fails part-way has already saved its earlier items: they are shown too.)
  $('import-geojson').onchange=async e=>{let count=0,skipped=0;try{const file=e.target.files[0];if(!file)return;if(file.size>16000000)throw Error('GeoJSON is too large.');const value=parseInterchange(await file.text(),file.name),features=value.type==='FeatureCollection'?value.features:[value];if(!Array.isArray(features)||features.length>100)throw Error('Import at most 100 features at a time.');const seen=new Set(markups.map(m=>m.id));for(const f of features){const g=f.geometry,p=f.properties||{};if(!g||!['Point','LineString','Polygon'].includes(g.type))throw Error('Only Point, LineString, and single-ring Polygon features are supported.');if(g.type==='Polygon'&&g.coordinates.length!==1)throw Error('Polygon holes are not supported.');const coordinates=g.type==='Point'?[g.coordinates]:g.type==='Polygon'?g.coordinates[0]:g.coordinates;const pts=coordinates.map(c=>({lat:c[1],lng:c[0]}));if(g.type==='Polygon'&&pts.length>1&&distance([pts[0],pts.at(-1)])<.1)pts.pop();const type=g.type==='Point'?'waypoint':g.type==='Polygon'?'area':'line';const featureId='import-'+[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([/\.(kml|gpx)$/i.test(file.name)?f.importName:p.name,g.type,pts]))))].map(b=>b.toString(16).padStart(2,'0')).join('').slice(0,40);if(seen.has(featureId)){skipped++;continue;}seen.add(featureId);await queueMarkup(featureId,async()=>{await api('markups/'+featureId,'PUT',{name:String(p.name||defaultName(type)).slice(0,120),type,points:pts,notes:typeof p.notes==='string'?p.notes:'',folder:typeof p.folder==='string'?p.folder:'',color:p.color||'#274e3c'});deletedMarkups.delete(featureId);});count++;}await refresh();toast(`Imported ${count} items.${skipped?` Skipped ${skipped} already imported or duplicated.`:''}`);}catch(e){toast(e.message);if(count)refresh().catch(()=>{});}finally{e.target.value='';}};
  const offlineStatus=text=>$('offline-status').replaceChildren(node('p',text,'helper'));
  const offlineActions=[$('offline-trip'),$('offline-download'),$('offline-delete')];
  async function changeOffline(action){
    if(offlineActions[0].disabled)return;
    for(const b of offlineActions)b.disabled=true;
    try{await action();}catch(e){offlineStatus(e.message);}finally{for(const b of offlineActions)b.disabled=false;}
  }
  $('offline-trip').onclick=()=>changeOffline(async()=>{
    offlineStatus('Downloading trip…');const c=map.getCenter();
    const network=await api('network','POST',{points:[{lat:c.lat,lng:c.lng}],sidewalks:true});
    await offline.saveTrip({routes:getRoutes(),activities:getActivities(),markups,network,draft:getDoc()});offlineStatus('Trip saved.');
  });
  $('offline-download').onclick=()=>changeOffline(async()=>{
    offlineStatus('Downloading map…');
    await offline.download(map.getBounds(),{url:$('offline-url').value.trim(),credit:$('offline-credit').value.trim(),license:$('offline-license').checked,min:Number($('offline-min').value),max:Number($('offline-max').value)},offlineStatus);
  });
  $('offline-show').onclick=async()=>{try{await offline.show(map);dialog.close();}catch(e){toast(e.message);}};
  $('offline-delete').onclick=()=>changeOffline(async()=>{
    if(await askDelete('Downloaded trip data','The trip data and basemap are removed from this browser. Your server keeps its copy.')){
      await offline.clear();$('offline-status').replaceChildren();toast('Downloaded data removed.');
    }
  });
  const savedForecast=button('Show saved forecast',()=>changeOffline(async()=>{const w=await offline.getJSON('weather');$('offline-status').replaceChildren(node('p',w?`Saved forecast for ${w.location}: ${w.current.temperature_2m} °C, wind ${w.current.wind_speed_10m} km/h. ${w.source||'Open-Meteo'}; fetched ${new Date(w.fetchedAt).toLocaleString()}. This is a stored forecast, not a live update.`:'No forecast saved on this device.','helper'));}));
  offlineActions.push(savedForecast);dialog.querySelector('[data-tool-pane="offline"]').append(savedForecast);

  async function openInitialRoute(id,libraryReady){
    if(!id||!/^[a-zA-Z0-9_-]{1,100}$/.test(id))return;
    const launch=window.firstMap;
    const fitLink=()=>fit(undefined,{...deepLinkFit(launch?.pending),scene:terrain.view3D?.scene});
    try{
      if(getDoc().id===id){ctx.switchTab('plan');fitLink();return;}
      const route=await api('routes/'+id);
      let derived=ctx.canReplaceDraft();
      if(!derived){
        await libraryReady.catch(()=>{});
        derived=ctx.canReplaceDraft();
      }
      const open=async()=>{
        if(await setDoc(route,{derived}))fitLink();
      };
      // Release the current view for the confirmation. Waiting here would also hold the tile gate.
      if(!derived&&launch)(launch.uncovered||launch.revealed).then(open).catch(e=>toast(e.message));
      else await open();
    }catch(e){toast(e.message);}
  }
  navigator.serviceWorker?.register('/sw.js').catch(()=>{});
  Promise.all([offline.getJSON('markups'),offline.getJSON('bookmark-writes')]).then(([cached,writes])=>{
    if(!markupGeneration&&!markupRevision&&(cached||writes?.length)){
      markups=localBookmarks(cached||[],writes||[]);syncFolders();contentRender();
    }
  }).catch(()=>{});
  // After an offline restart identity is still unconfirmed. A failed network request may use
  // the last signed-in library's map-only leg, then its explicitly downloaded walking area.
  // The walking network saved with offline maps comes first (offline-network.js): it covers each downloaded route.
  const snapOffline=data=>offline.snap(data,async()=>{
    let first;try{const saved=await snapSaved(data,TILE_CACHE);if(saved)return saved;}catch(e){first=e;}
    const net=await offline.getJSON('network').catch(()=>null);
    if(!net)throw first||Error('No offline walking graph saved for this browser.');
    return {...routeOnGraph(net,data.start,data.end,data.lenient?{maxSnap:1500}:{}),stale:true};
  });
  return {openInitialRoute,getBaseLayer:()=>base,poiTap,selectBookmark,poiPins:(poi,starts,selected)=>markPoi(poi,starts,flat,Marker,terrain,selected),dropWaypoint,snap:(data,load)=>offline.snap(data,load),begin,drawing:()=>active?{type:active,points:points.length}:null,routeLinks,exportGeoJSON:route=>download(`${(route.name||'route').replace(/[^\w .-]+/g,'').trim()||'route'}.geojson`,toGeoJSON([route]),'application/geo+json'),toggle3D,folderNames,flyToPlace,markSearch,openMarkup,refresh,cancelDrawing,getOffline:key=>offline.getJSON(key),saveOffline:(key,value)=>offline.saveJSON(key,value),cacheRoute:(id,route)=>offline.cacheRoute(id,route),setBaseLayer:value=>{base=value;terrain.setBase(value);},getScene3D:()=>terrain.view3D?.scene,setOverlay3D:(group,o)=>terrain.setOverlay(group,o),setMapboxToken:token=>{terrain.setMapboxToken(token);},setVectorBasemap:on=>terrain.setVectorBasemap(on),setViewed3D:(o,fit)=>terrain.setViewed(o,fit),open3DAt:(camera,destination)=>{if(terrain.view3D)return;
    terrain.camera3D={...camera,flat:{lat:camera.center[1],lng:camera.center[0],zoom:camera.zoom+1}};
    terrain.launchDestination=destination;if(camera.base==='mapbox')base='mapbox';toggle3D();},setHistory3D:o=>terrain.setHistory(o),setSaved3D:o=>terrain.setSaved(o),saveMarkup,deleteMarkup,snapOffline,onMapClick:p=>{if(!active)return false;place(p);return true;}};
}
function download(name,value,type){const url=URL.createObjectURL(new Blob([typeof value==='string'?value:JSON.stringify(value,null,2)],{type})),a=node('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
