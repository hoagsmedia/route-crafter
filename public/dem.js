// Elevation tiles (Terrarium RGBA, 256×256) sometimes hold impossible heights: gaps in a lidar survey arrive as
// −22,000 m, and the global model has a few pixels hundreds to thousands of metres high in San Diego Bay. 3D draws
// them as spikes (the deep ocean floor in the global model is real, and kept). mend() puts each one back to the ground around it. Used by the server and by the 3D tile loader.
const SIZE=256;
const height=(d,i)=>d[i*4]*256+d[i*4+1]+d[i*4+2]/256-32768;
function put(d,i,v){const e=Math.round((v+32768)*256);d[i*4]=e>>16&255;d[i*4+1]=e>>8&255;d[i*4+2]=e&255;d[i*4+3]=255;}

/** Mends `data` in place; true when any pixel changed. `mpp` is the tile's metres per pixel. A pixel is wrong when it
 *  is no real height on Earth (the ocean floor included), or stands more than max(50 m, 2 pixels' width) above or below the middle of its eight
 *  neighbours: steeper than any real slope, so a cliff or a summit is never touched. A few passes clear small clusters. */
export function mend(data,mpp=0){
  const h=new Float32Array(SIZE*SIZE);for(let i=0;i<h.length;i++)h[i]=height(data,i);
  const real=v=>v>-11000&&v<9000,limit=Math.max(50,2*mpp),ring=new Float32Array(8);let changed=false;
  for(let pass=0;pass<4;pass++){let fixed=0;
    for(let y=0;y<SIZE;y++)for(let x=0;x<SIZE;x++){const i=y*SIZE+x;let n=0;
      for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){if(!dx&&!dy)continue;const X=x+dx,Y=y+dy;if(X<0||Y<0||X>=SIZE||Y>=SIZE)continue;const v=h[Y*SIZE+X];if(real(v))ring[n++]=v;}
      if(!n)continue;// inside a large gap: filled from its edges on later passes
      const around=ring.subarray(0,n).sort()[n>>1];
      if(real(h[i])&&(!mpp||Math.abs(h[i]-around)<=limit))continue;
      h[i]=around;put(data,i,around);fixed++;}
    if(!fixed)break;changed=true;}
  // What is still missing (a gap wider than the passes reach) takes the middle height of the rest of the tile.
  const rest=[...h].filter(real).sort((a,b)=>a-b),mid=rest.length?rest[rest.length>>1]:0;
  for(let i=0;i<h.length;i++)if(!real(h[i])){h[i]=mid;put(data,i,mid);changed=true;}
  return changed;}

/** An elevation tile's address. `v` names how the server cuts tiles: when that changes (joins between surveys
 *  blended, 2026-11-30), tiles kept by the browser under the old address are not used again. */
export const terrainTileUrl=key=>`/api/terrain-tile/${key}.png?v=2`;
/** Metres per pixel of a 256-px tile at zoom z, row y. */
export const metresPerPixel=(z,y)=>{const n=Math.PI-2*Math.PI*(y+.5)/2**z;return 40075016.7*Math.cos(Math.atan(Math.sinh(n)))/(256*2**z);};

// Slope, viewshed and temperature rasters share decoded DEM tiles (at most 25 MiB).
const tileImages=new Map();
export function imageData(z,x,y){
  const key=z+'/'+x+'/'+y;
  if(tileImages.has(key))return tileImages.get(key);
  let standIn=false;
  const task=(async()=>{
    // A hung download must not hold this key for good: every later tile here would wait on it.
    const r=await fetch(terrainTileUrl(key),{signal:AbortSignal.timeout?.(60000)});if(!r.ok)throw Error('Elevation tiles could not load.');
    standIn=r.headers.has('x-terrain-stopgap')||r.headers.has('x-rc-scaled');
    const bitmap=await createImageBitmap(await r.blob(),{colorSpaceConversion:'none',premultiplyAlpha:'none'});
    const c=document.createElement('canvas');c.width=c.height=SIZE;
    const ctx=c.getContext('2d',{willReadFrequently:true});
    try{ctx.drawImage(bitmap,0,0);return ctx.getImageData(0,0,SIZE,SIZE).data;}finally{bitmap.close();}
  })().catch(e=>{if(tileImages.get(key)===task)tileImages.delete(key);throw e;});
  if(tileImages.size>=100)tileImages.delete(tileImages.keys().next().value);
  tileImages.set(key,task);
  // Stand-in heights (lidar still being cut, or scaled offline) are used once, not kept for the session.
  task.then(()=>{if(standIn&&tileImages.get(key)===task)tileImages.delete(key);},()=>{});
  return task;
}
export const pixelHeight=(data,x,y)=>height(data,Math.max(0,Math.min(255,y))*SIZE+Math.max(0,Math.min(255,x)));

/** Ground height (m) at a place from the terrain tiles, which offline maps save (and the service worker scales from a
 *  saved parent). Used for the saved forecast when the server cannot be reached. */
export async function elevationAt(lat,lng){
  for(const z of [14,10]){
    const n=2**z,fx=(lng+180)/360*n,fy=(1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2*n,x=Math.floor(fx),y=Math.floor(fy);
    try{const v=pixelHeight(await imageData(z,x,y),Math.floor((fx-x)*SIZE),Math.floor((fy-y)*SIZE));if(v>-11000&&v<9000)return v;}catch{/* the coarser tile next */}
  }
  throw Error('Elevation unavailable offline.');
}
