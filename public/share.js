import {googleSignIn} from './reachability.js';
import {bookmarkPin} from './bookmark-icons.js';
try{
  const pending=sessionStorage.getItem('rc-pending-share');
  if(!location.hash&&/^#[a-f0-9]{64}$/.test(pending))history.replaceState(null,'',pending);
  sessionStorage.removeItem('rc-pending-share');
}catch{}
const $=id=>document.getElementById(id),token=location.hash.slice(1),map=L.map('map').setView([37.74,-119.58],12),shapes=L.featureGroup().addTo(map);
L.tileLayer('https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}',{maxNativeZoom:16,maxZoom:19,attribution:'Topo: <a href="https://www.usgs.gov/programs/national-geospatial-program/national-map">USGS The National Map</a> (public domain)'}).addTo(map);
// A stalled connection or a proxy's HTML error page ends in a message, not a page stuck on Loading.
async function request(method='GET',body){
  const r=await fetch('/api/shared',{method,signal:AbortSignal.timeout?.(30000),
    headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
  const v=await r.json().catch(()=>({error:`Unexpected response from the server (${r.status}). Try again in a minute.`}));
  if(r.status===401&&v.signIn){
    sessionStorage.setItem('rc-pending-share',location.hash);
    history.replaceState(null,'',location.pathname);
    googleSignIn(v);
  }
  if(!r.ok)throw Error(v.error||'Sharing unavailable.');
  return v;
}
async function load(){try{const result=await request();$('share-title').textContent=result.scope.folder||'Shared adventure';$('share-info').textContent=`${result.permission==='contribute'?'View and contribute':'View only'} · link expires ${new Date(result.expires).toLocaleDateString()}`;$('share-items').replaceChildren();shapes.clearLayers();for(const d of result.documents){const div=document.createElement('article');div.className='library-card';const title=document.createElement('h3');title.textContent=d.name;const text=document.createElement('p');text.textContent=d.notes||`${({waypoint:'Bookmark',line:'Line',area:'Area',activities:'Hike',routes:'Route'})[d.type||d.kind]||d.kind} · ${((d.distance||0)/1000).toFixed(2)} km`;div.append(title,text);$('share-items').append(div);const coordinates=d.points.map(p=>[p.lat,p.lng]),shape=d.type==='waypoint'?L.marker(coordinates[0],{title:d.name,icon:L.divIcon({className:'saved-waypoint',html:bookmarkPin(d),iconSize:[44,44],iconAnchor:[22,44]})}):d.type==='area'?L.polygon(coordinates,{color:d.color}):L.polyline(coordinates,{color:d.color||'#274e3c',weight:d.weight||4});const label=document.createElement('span');label.textContent=d.name;shape.bindTooltip(label).addTo(shapes);}if(shapes.getLayers().length)if(shapes.getBounds().isValid())map.fitBounds(shapes.getBounds(),{padding:[30,30],maxZoom:16});$('share-error').textContent='';$('contribute-form').hidden=result.permission!=='contribute';}catch(e){$('contribute-form').hidden=true;$('share-info').textContent='';$('share-items').replaceChildren();shapes.clearLayers();$('share-title').textContent='Sharing unavailable';$('share-error').textContent=e.message;}}
$('contribute-form').onsubmit=async e=>{e.preventDefault();const button=e.currentTarget.querySelector('button');if(button.disabled)return;button.disabled=true;try{await request('POST',{type:'waypoint',name:$('contribute-name').value,notes:$('contribute-notes').value,points:[{lat:Number($('contribute-lat').value),lng:Number($('contribute-lng').value)}]});await load();$('contribute-form').reset();}catch(e){$('share-error').textContent=e.message;}finally{button.disabled=false;}};
load();
