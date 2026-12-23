// Hike Season's snow, painted onto the sharp aerial photos. Where snow usually lies comes from this server
// (lib/snow.mjs: 20 m satellite snow bands, the middle of three years). How it lies comes from the photo and the ground:
// trees and cliffs show through, and thin snow leaves the sunny, exposed ground first. Each map tile is one draw of a
// small WebGL program on the device, from three images the map mostly has already, so tiles take a millisecond or two and
// the server draws nothing. On a drawn map (Topo, Terrain, Street) there is no photo: the snow is a pale, shaded layer for
// the map's lines and names to lie on. Offered to MapLibre as rcsnow://<window>/<style>/z/x/y, in 2D and 3D alike.
import {terrainTileUrl} from './dem.js';
export const SNOW_ZOOM=[9,17],SNOW_CREDIT='Snow: Sentinel-2, Copernicus (ESA) via Microsoft Planetary Computer';
const INDEX=[9,13],DEM_MAX=14,GUTTER=2,INDEX_SIZE=256+2*GUTTER,KEPT=64;
const ESRI=(z,x,y)=>`https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
/** What the snow lies on: aerial photos, the vector maps (it goes under their lines) or paper map tiles (lines printed in,
 *  so they must show through it). */
export const SNOW_ON=['photo','map','map-dark','paper','paper-dark'];
export const snowOn=(kind,dark)=>kind==='photo'?kind:dark?kind+'-dark':kind;
/** `flat`: without light of its own, for the sun slider. */
export const snowTiles=(key,flat=false,on='photo')=>`rcsnow://${key}/${Math.max(0,SNOW_ON.indexOf(on))*2+(flat?1:0)}/{z}/{x}/{y}`;
/** The coarser tile that covers z/x/y at zoom `at` or lower: its address, and where z/x/y lies in it (offset, size 0–1). */
export function within(z,x,y,at){const d=Math.max(0,z-at),k=2**d;return {z:z-d,x:x>>d,y:y>>d,ox:(x%k)/k,oy:(y%k)/k,size:1/k};}
/** The snow map tile for a map tile: one zoom coarser (its band is 20 m), between the zooms the server has. */
export const indexFor=(z,x,y)=>within(z,x,y,Math.max(INDEX[0],Math.min(INDEX[1],z-1)));
/** Snow map pixels (R cover, G clear looks, B snow index) → the same weighted by whether the ground was seen, so that
 *  smoothing between pixels never mixes unseen ground in as bare. */
export function weigh(d){for(let i=0;i<d.length;i+=4){if(!d[i+1])d[i]=d[i+1]=d[i+2]=0;else d[i+1]=255;d[i+3]=255;}return d;}
/** A weighed snow map in short: 16 × 16 cells, each 0 bare, 1 some snow, 2 mostly never seen. */
export function summary(d){const out=new Uint8Array(256);
  for(let c=0;c<256;c++){let snow=0,unseen=0;for(let y=0;y<16;y++)for(let x=0;x<16;x++){const k=((GUTTER+(c>>4)*16+y)*INDEX_SIZE+GUTTER+(c&15)*16+x)*4;if(!d[k+1])unseen++;else if(d[k]>90)snow++;}
    out[c]=unseen>128?2:snow>5?1:0;}return out;}

const vertex=`#version 300 es
out vec2 uv;
void main(){uv=vec2(gl_VertexID==1?2.:0.,gl_VertexID==2?2.:0.);gl_Position=vec4(uv.x*2.-1.,1.-uv.y*2.,0.,1.);}`;
const fragment=`#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 uv;
uniform sampler2D photo,index,dem;
uniform vec3 inIndex,inDem;   // where this tile lies in them: offset, size
uniform float mpp,demMpp,flatLight,known;
uniform vec3 onMap;           // drawn map: 1 if it is one, 1 if it is dark, how solid the snow is
uniform vec2 origin;          // tile corner in metres, wrapped, for noise that runs on across tiles
out vec4 color;
float hash(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
float noise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
  return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),f.x),f.y);}
float fall(float a,float b,float v){return 1.-smoothstep(a,b,v);}
// The snow map, smoothed across its 13–20 m pixels (cubic B-spline in four taps).
vec3 cover(vec2 at){
  vec2 size=vec2(${INDEX_SIZE}.),p=(at*256.+${GUTTER}.)-.5,f=fract(p),b=floor(p);
  vec2 f2=f*f,f3=f2*f,w0=(1.-f)*(1.-f)*(1.-f)/6.,w1=(4.-6.*f2+3.*f3)/6.,w3=f3/6.,w2=1.-w0-w1-w3;
  vec2 g0=w0+w1,g1=w2+w3,a=(b-.5+w1/g0)/size,c=(b+1.5+w3/g1)/size;
  return g0.y*(g0.x*texture(index,a).rgb+g1.x*texture(index,vec2(c.x,a.y)).rgb)+g1.y*(g0.x*texture(index,vec2(a.x,c.y)).rgb+g1.x*texture(index,c).rgb);
}
float metres(ivec2 p){vec4 t=texelFetch(dem,p,0)*255.;return t.r*256.+t.g+t.b/256.;}
// Past the tile's edge the slope carries on, so the light on two tiles meets.
float tall(ivec2 p){ivec2 c=clamp(p,ivec2(0),ivec2(255));return p==c?metres(c):2.*metres(c)-metres(clamp(2*c-p,ivec2(0),ivec2(255)));}
float height(vec2 p){vec2 q=p-.5,f=fract(q);ivec2 i=ivec2(floor(q));
  return mix(mix(tall(i),tall(i+ivec2(1,0)),f.x),mix(tall(i+ivec2(0,1)),tall(i+ivec2(1,1)),f.x),f.y);}
float lum(vec3 c){return dot(c,vec3(.3,.59,.11));}
// Dark, greenish and darker than around it: a tree or its shade.
float wood(vec3 c,float around){float l=lum(c);
  return clamp(fall(.2,.44,l)*.8+fall(-.08,.01,l-around)*.55+smoothstep(.015,.06,c.g-.5*(c.r+c.b))*.15*fall(.3,.5,l),0.,1.);}
void main(){
  vec3 s=cover(inIndex.xy+uv*inIndex.z);
  float seen=known*smoothstep(.35,.65,s.g);
  vec2 m=origin+uv*256.*mpp;
  // Ground never seen clearly: faint stripes, not bare and not white.
  float stripe=smoothstep(.35,.5,abs(fract((gl_FragCoord.x+gl_FragCoord.y)/16.)-.5)*2.);
  vec4 unknown=vec4(mix(vec3(.93),mix(vec3(.38,.46,.56),vec3(.7,.77,.85),onMap.y),onMap.x),1.)*.22*stripe*(1.-seen);
  float c=s.r/max(s.g,.02),deep=smoothstep(.82,.94,s.b/max(s.g,.02)*2.-1.);
  if(c*seen<.004){color=unknown;return;}
  vec2 q=(inDem.xy+uv*inDem.z)*256.;
  vec2 g=vec2(height(q+vec2(1,0))-height(q-vec2(1,0)),height(q+vec2(0,1))-height(q-vec2(0,1)))/(2.*demMpp);
  float n=1./sqrt(dot(g,g)+1.),slope=degrees(acos(clamp(n,0.,1.)));
  float rough=.6*noise(m/34.)+.4*noise(m/11.);
  vec3 toSun=vec3(.2,.76,.62);float face=clamp(dot(vec3(-g,1.)*n,toSun),0.,1.)/toSun.z;
  if(onMap.x>.5){
    // On a drawn map: one calm layer with a clear edge, blue in the shade so that white shows on pale paper.
    float lies=smoothstep(.22,.5,c+(rough-.5)*.16*fall(8.,30.,mpp))*(1.-.45*smoothstep(48.,66.,slope))*seen,lit=mix(smoothstep(.35,1.15,face),.8,flatLight);
    vec3 ice=mix(mix(vec3(.66,.77,.92),vec3(.97,.985,1.),lit),mix(vec3(.36,.45,.56),vec3(.72,.8,.88),lit),onMap.y);
    lies*=onMap.z;color=vec4(ice*lies,lies)+unknown*(1.-lies);return;
  }
  float wide=clamp(log2(12./mpp),0.,5.),reach=exp2(wide)/512.;
  vec3 p=texture(photo,uv).rgb,around3=(textureLod(photo,uv+vec2(-reach),wide).rgb+textureLod(photo,uv+vec2(reach),wide).rgb+textureLod(photo,uv+vec2(reach,-reach),wide).rgb+textureLod(photo,uv+vec2(-reach,reach),wide).rgb)*.25;
  float around=lum(around3),l=lum(p);
  float tree=wood(mix(p,textureLod(photo,uv,1.).rgb,.5*fall(3.,5.,mpp)),around)*(1.-.35*deep);
  tree=smoothstep(.3,.62,tree);// a tree or not: grass and shrubs lie under the snow, more so when it is deep
  // The satellite saw treetops too: between them the ground holds more than the average says.
  c=clamp(c/(1.-.55*fall(.16,.36,around)),0.,1.);
  float south=clamp(-g.y*n*1.4,-1.,1.);
  // What melts out first: sunny slopes, and a natural scatter. Seen from far away, thin snow is simply paler.
  float first=clamp(.42+.2*south+(rough-.5)*.9,.02,.98);
  float soft=mix(.09,.55,smoothstep(5.,32.,mpp)),t=c*(1.+2.*soft)-soft;
  float snow=smoothstep(first-soft,first+soft,t)*(1.-.94*tree)*(1.-.8*smoothstep(45.,64.,slope))*seen;
  // Its colour: with the sun slider on, plain snow for that light to fall on; otherwise a mild midday sun from the south.
  float bright=clamp(.52+.42*face,0.,1.02);
  vec3 tint=mix(vec3(.74,.82,.95),vec3(1.,.985,.955),smoothstep(.55,1.,bright))*(.3+.68*bright);
  tint=mix(tint,vec3(.93,.945,.97),flatLight)+clamp(l-around,-.12,.12)*.35;
  snow*=.97;color=vec4(clamp(tint,0.,1.)*snow,snow)+unknown*(1.-snow);
}`;

let painter=null;
function paintSurface(){
  if(painter&&!painter.gl.isContextLost())return painter;
  const canvas=typeof OffscreenCanvas==='function'?new OffscreenCanvas(256,256):Object.assign(document.createElement('canvas'),{width:256,height:256});
  const gl=canvas.getContext('webgl2',{alpha:true,premultipliedAlpha:true,antialias:false,depth:false,preserveDrawingBuffer:true});if(!gl)throw Error('WebGL 2 is not available.');
  const program=gl.createProgram();
  for(const [type,source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]){const s=gl.createShader(type);gl.shaderSource(s,source);gl.compileShader(s);gl.attachShader(program,s);gl.deleteShader(s);}
  gl.linkProgram(program);if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(program)||'Snow shader');
  const at=Object.fromEntries(['photo','index','dem','inIndex','inDem','mpp','demMpp','flatLight','known','onMap','origin'].map(n=>[n,gl.getUniformLocation(program,n)]));
  gl.useProgram(program);gl.bindVertexArray(gl.createVertexArray());gl.viewport(0,0,256,256);gl.disable(gl.BLEND);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,false);gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL,gl.NONE);
  const textures=['photo','index','dem'].map((name,i)=>{const t=gl.createTexture();gl.activeTexture(gl.TEXTURE0+i);gl.bindTexture(gl.TEXTURE_2D,t);gl.uniform1i(at[name],i);
    for(const [k,v] of [[gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE],[gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE],[gl.TEXTURE_MAG_FILTER,name==='dem'?gl.NEAREST:gl.LINEAR],[gl.TEXTURE_MIN_FILTER,name==='dem'?gl.NEAREST:name==='photo'?gl.LINEAR_MIPMAP_LINEAR:gl.LINEAR]])gl.texParameteri(gl.TEXTURE_2D,k,v);return t;});
  return painter={canvas,gl,at,textures,held:[null,null]};
}
/** One tile, painted: an ImageBitmap (or, before iOS 16.4, one made from a page canvas). */
const SOLID={map:.94,'map-dark':.62,paper:.62,'paper-dark':.5};
function paint({photo,index,dem,z,y,x,flat,on,inIndex,inDem}){
  const p=paintSurface(),{gl,at,held}=p,mpp=40075016.7/Math.cosh(Math.PI*(1-2*(y+.5)/2**z))/(256*2**z);
  const put=(i,image)=>{gl.activeTexture(gl.TEXTURE0+i);gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,gl.RGBA,gl.UNSIGNED_BYTE,image);};
  if(photo){put(0,photo);gl.generateMipmap(gl.TEXTURE_2D);}
  // Neighbouring tiles share their snow map and heights: sent to the GPU once.
  if(index&&held[0]!==index){put(1,index.image);held[0]=index;}
  if(dem&&held[1]!==dem){put(2,dem);held[1]=dem;}
  gl.uniform3f(at.inIndex,inIndex.ox,inIndex.oy,inIndex.size);gl.uniform3f(at.inDem,inDem.ox,inDem.oy,inDem.size);
  gl.uniform1f(at.mpp,mpp);gl.uniform1f(at.demMpp,mpp*2**(z-inDem.z));gl.uniform1f(at.flatLight,flat?1:0);gl.uniform1f(at.known,index?1:0);
  gl.uniform3f(at.onMap,SOLID[on]?1:0,on.endsWith('-dark')?1:0,SOLID[on]||1);
  // Metres from a corner that nearby tiles share (kept small: 32-bit positions).
  const wide=2**Math.max(0,z-9);gl.uniform2f(at.origin,(x%wide)*256*mpp,(y%wide)*256*mpp);
  gl.drawArrays(gl.TRIANGLES,0,3);
  return p.canvas.transferToImageBitmap?p.canvas.transferToImageBitmap():createImageBitmap(p.canvas);
}

const RAW={premultiplyAlpha:'none',colorSpaceConversion:'none'};
const kept=new Map(),looked=new Map();
// Snow maps and heights serve many tiles: kept decoded, the oldest dropped. A failed one is asked for again next time.
function shared(key,load){let hit=kept.get(key);if(hit){kept.delete(key);kept.set(key,hit);return hit;}
  hit=load();kept.set(key,hit);hit.catch(()=>{if(kept.get(key)===hit)kept.delete(key);});
  if(kept.size>KEPT)kept.delete(kept.keys().next().value);return hit;}
const fetchImage=async(url,signal)=>{const r=await fetch(url,{signal:signal||AbortSignal.timeout?.(60000)});if(r.status===204||r.status===404)return null;if(!r.ok)throw Error('Tile '+r.status);return createImageBitmap(await r.blob(),RAW);};
// Snow maps are asked for a few at a time, the newest first (what you are looking at now), so photos, the ground and the
// rest of the app never wait behind them. HTTP/1 has six connections in all.
const queue=[];let asking=0;
const room=()=>/^h[23]/.test(performance.getEntriesByType?.('navigation')[0]?.nextHopProtocol||'')?8:3;
// The server makes them in blocks (lib/snow.mjs): one tile of a block is asked for, the rest follow once it is made.
const making=new Set(),blockOf=({z,x,y})=>{const b=z>11?11:9;return [b,x>>z-b,y>>z-b].join('/');};
function next(){while(asking<room()){const i=queue.findLastIndex(q=>!making.has(q.block));if(i<0)return;const [{go,done,fail,block}]=queue.splice(i,1);
  asking++;making.add(block);go().then(done,fail).finally(()=>{asking--;making.delete(block);next();});}}
const inTurn=(tile,go)=>new Promise((done,fail)=>{queue.push({go,done,fail,block:blockOf(tile)});next();});
const snowMap=(key,i)=>shared(`snow/${key}/${i.z}/${i.x}/${i.y}`,async()=>{
  const bitmap=await inTurn(i,()=>fetchImage(`/api/snow-tile/${key}/${i.z}/${i.x}/${i.y}.png?v=3`));if(!bitmap){looked.set(`${key}/${i.z}/${i.x}/${i.y}`,new Uint8Array(256).fill(2));return null;}
  const c=typeof OffscreenCanvas==='function'?new OffscreenCanvas(INDEX_SIZE,INDEX_SIZE):Object.assign(document.createElement('canvas'),{width:INDEX_SIZE,height:INDEX_SIZE}),ctx=c.getContext('2d',{willReadFrequently:true});
  ctx.drawImage(bitmap,0,0);bitmap.close?.();const image=ctx.getImageData(0,0,INDEX_SIZE,INDEX_SIZE),at=`${key}/${i.z}/${i.x}/${i.y}`;
  looked.delete(at);looked.set(at,summary(weigh(image.data)));if(looked.size>400)looked.delete(looked.keys().next().value);return {image};});
const heights=d=>shared(`dem/${d.z}/${d.x}/${d.y}`,()=>fetchImage(terrainTileUrl(`${d.z}/${d.x}/${d.y}`)));
// The same photo the map shows under the snow: NAIP close up in the lower 48, else the global imagery.
const photoOf=async(z,x,y,signal)=>(z>=12?await fetchImage(`/api/imagery-tile/${z}/${x}/${y}.webp`,signal).catch(e=>{if(e.name==='AbortError')throw e;return null;}):null)||fetchImage(ESRI(z,x,y),signal);

/** A head start on the snow under a place (Map layers was opened): the server makes a whole block of it. */
export function warmSnow(key,lat,lng){for(const z of [13,11]){const n=2**z;snowMap(key,{z,x:Math.floor((lng+180)/360*n),y:Math.floor((1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2*n)}).catch(()=>{});}}

/** What the snow maps loaded so far say about an area {west, south, east, north}: whether any snow is usual there and
 *  whether part of it was never seen clearly. Null before any has loaded. */
export function snowIn(key,{west,south,east,north}){
  const row=(lat,n)=>(1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2*n;let cells=0,snow=0,unseen=0;
  for(const [k,m] of looked){const [w,z,x,y]=k.split('/');if(w!==key)continue;const n=2**z;
    const left=((west+180)/360*n-x)*16,right=((east+180)/360*n-x)*16,top=(row(north,n)-y)*16,bottom=(row(south,n)-y)*16;
    if(right<0||left>16||bottom<0||top>16)continue;
    for(let c=0;c<256;c++){const cx=c&15,cy=c>>4;if(cx+1<left||cx>right||cy+1<top||cy>bottom)continue;cells++;if(m[c]===1)snow++;else if(m[c]===2)unseen++;}}
  return cells?{snow:snow>0,unseen:unseen>cells*.02}:null;}

// How it is going, for the badge: tiles still being made, and whether any failed.
const status={key:null,loading:0,failed:false};let told=0;
const tell=()=>{told||=setTimeout(()=>{told=0;window.dispatchEvent(new CustomEvent('snow-status',{detail:{...status}}));},120);};
/** Starts watching a window (or none): what was loading or failed before no longer counts. */
export function watchSnow(key){Object.assign(status,{key,loading:0,failed:false});tell();}
export function retrySnow(){status.failed=false;tell();}

const registered=new WeakSet();
/** Teaches a MapLibre module the rcsnow:// tiles. */
export function installSnow(maplibre){
  if(registered.has(maplibre))return;registered.add(maplibre);
  // MapLibre loads 16 images at a time by default; snow being made would hold those places up for the photos.
  maplibre.setMaxParallelImageRequests?.(64);
  maplibre.addProtocol('rcsnow',async({url},control)=>{
    const [,key,style,z,x,y]=url.match(/^rcsnow:\/\/([^/]+)\/(\d)\/(\d+)\/(\d+)\/(\d+)$/).map((v,i)=>i>1?Number(v):v),signal=control?.signal,flat=style&1,on=SNOW_ON[style>>1];
    const inIndex=indexFor(z,x,y),inDem=within(z,x,y,DEM_MAX),mine=()=>status.key===key;
    if(mine()){status.loading++;tell();}
    try{
      const left=new Promise((_,no)=>signal?.addEventListener('abort',()=>no(new DOMException('Not needed any more.','AbortError')),{once:true}));
      const [index,photo,dem]=await Promise.race([left,Promise.all([snowMap(key,inIndex),on==='photo'?photoOf(z,x,y,signal):null,heights(inDem)])]);
      signal?.throwIfAborted?.();
      if(on==='photo'&&!photo||!dem)throw Error('The ground under the snow did not load.');
      const data=await paint({photo,index,dem,z,x,y,flat,on,inIndex,inDem});photo?.close?.();
      return {data};
    }catch(e){
      // Never shown as "no snow": the photo stays plain, the badge says so, and it is tried again (season.js).
      if(e.name!=='AbortError'&&mine())status.failed=true;
      throw e.name==='AbortError'?e:Object.assign(e,{rcQuiet:true});
    }finally{if(mine()){status.loading=Math.max(0,status.loading-1);tell();}}
  });
}
