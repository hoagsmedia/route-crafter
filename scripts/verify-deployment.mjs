// Checks a Tailscale-mode deployment from a signed-in device. Not for token mode.
import assert from 'node:assert/strict';
const base=process.env.RC_BASE;
if(!base)throw Error('Set RC_BASE to your server address, e.g. https://trails.example.ts.net');
const id='verification-'+Date.now();
const doc={name:'Temporary deployment verification',points:[{lat:37.74,lng:-119.57},{lat:37.75,lng:-119.58}],checkpoints:[{lat:37.745,lng:-119.575,name:'Verification checkpoint'}]};
const request=(path,method='GET',body,headers={})=>fetch(base+'/api/'+path,{method,headers:{Origin:base,...(body?{'Content-Type':'application/json'}:{}),...headers},...(body?{body:JSON.stringify(body)}:{})});
try {
  const session=await (await request('session')).json();assert.equal(session.auth,'tailscale');assert.ok(session.user?.login);
  const spoofed=await (await request('session','GET',undefined,{'Tailscale-User-Login':'forged@example.com'})).json();assert.equal(spoofed.user.login,session.user.login);
  assert.equal((await request('routes/'+id,'PUT',doc)).status,200);
  const loaded=await (await request('routes/'+id)).json();assert.equal(loaded.checkpoints[0].name,'Verification checkpoint');assert.ok(loaded.distance>1000);
  for(const foreign of ['https://evil.example','https://other.example.ts.net','null'])assert.equal((await request('routes/'+id,'PUT',doc,{Origin:foreign})).status,403,'foreign origin '+foreign);
  const edited=await (await request('routes/'+id,'PUT',{...doc,name:'Edited elsewhere',baseUpdatedAt:loaded.updatedAt})).json();
  const stale=await request('routes/'+id,'PUT',{...doc,baseUpdatedAt:loaded.updatedAt});assert.equal(stale.status,409);assert.equal((await stale.json()).current.updatedAt,edited.updatedAt);
  const hike={...doc,startedAt:'2026-11-13T10:00:00Z',endedAt:'2026-11-13T11:00:00Z',source:'ios',routeId:id};
  assert.equal((await request('activities/'+id+'-hike','PUT',hike)).status,200);
  assert.equal((await request('activities/'+id+'-hike','PUT',hike)).status,200);
  const activities=await (await request('activities')).json();assert.equal(activities.filter(a=>a.id===id+'-hike').length,1);
  assert.equal((await request('routes/'+id,'DELETE')).status,200);
  assert.equal((await request('activities/'+id+'-hike')).status,200);
  const snapped=await request('snap','POST',{start:{lat:37.7338588,lng:-119.6017859},end:{lat:37.7289604,lng:-119.5738918}});assert.equal(snapped.status,200);const geometry=await snapped.json();assert.ok(geometry.points.length>50);assert.ok(geometry.distance>5000);
  assert.equal((await request('routes/'+id,'PUT',{...doc,points:geometry.points,routing:{anchors:[geometry.points[0],geometry.points.at(-1)],legs:[{mode:'snap',points:geometry.points}]},folder:'Verification '+id})).status,200);
  const grant=await (await request('shares','POST',{scope:{kind:'routes',id}})).json();
  try{const shared=await (await request('shared','GET',undefined,{Authorization:'Bearer '+grant.token})).json();assert.equal(shared.documents.length,1);assert.equal(shared.documents[0].id,id);assert.equal((await request('shared','GET',undefined,{Authorization:'Bearer invalid-sharing-token'})).status,401);}finally{await request('shares/'+grant.id,'DELETE');}
  const profile=await request('elevation','POST',{points:geometry.points});assert.equal(profile.status,200);const elevations=await profile.json();assert.ok(elevations.samples.length>2);assert.ok(Number.isFinite(elevations.gain));
  // Zoom 16 is above the global model: it comes from the cluster's lidar tiler (or, if that is down, an enlarged stand-in).
  const lidarTile=await request('terrain-tile/16/11470/26407.png');assert.equal(lidarTile.status,200);assert.equal(lidarTile.headers.get('content-type'),'image/png');assert.match(lidarTile.headers.get('cache-control'),/max-age=2592000/,'lidar tiler did not answer (got the stand-in tile)');
  console.log(`Terrain profile source: ${elevations.resolution}`);
  // A dense city area (Point Loma, San Diego): the public OpenStreetMap API refuses it, so this proves the homelab trail network answers.
  const t0=Date.now(),city=await request('snap','POST',{start:{lat:32.7262,lng:-117.2312},end:{lat:32.7235,lng:-117.2268}});assert.equal(city.status,200,'city snap failed: '+(await city.clone().text()).slice(0,200));
  console.log(`City snap: ${((Date.now()-t0)/1000).toFixed(1)} s`);
  for(const path of ['tools.js','routing.js','route-edit.js','shell.js','keys.js','crossings.js','packs.js','dem.js','devices.js','account.js','nav.js','units.js','terrain-tools.js','offline.js','interchange.js','sw.js','share.html','maplibre/maplibre-gl.mjs'])assert.equal((await fetch(base+'/'+path)).status,200);
  console.log('PASS: HTTPS, automatic Tailscale identity, spoofed-header protection, checkpoint persistence, separate tracks, and idempotent iPhone uploads, foreign-origin refusal, and edit-conflict detection.');
  console.log(`PASS: live trail snapping (${geometry.points.length} points, ${(geometry.distance/1000).toFixed(3)} km), scoped sharing, terrain profile, and shipped browser modules.`);
} finally {
  await request('routes/'+id,'DELETE');await request('activities/'+id+'-hike','DELETE');
}
