// Shared WebGL terrain renderer for the landing page and the self-host page.
// prepareTerrain(section, {scene}) picks the scene from the option, or from the section id as the landing page does:
//   hero (San Gorgonio), rainier (topo to satellite to the Skyline Trail), weather (Mt. Whitney climb),
//   watch (chase view), load (Mt. Whitney: flat map, low detail, sharpening, sharp).
const clamp01 = t => Math.max(0, Math.min(1,t));
const mix = (a,b,t) => a+(b-a)*t;
const smooth = t => { t=clamp01(t); return t*t*(3-2*t); };
// Camera moves use the quintic curve: no visible start or stop.
const ease = t => { t=clamp01(t); return t*t*t*(t*(6*t-15)+10); };
const phase = (t,a,b) => smooth((t-a)/(b-a));
const glide = (t,a,b) => ease((t-a)/(b-a));
const feet = m => m*3.28084;
const number = n => Math.round(n).toLocaleString('en-US');
const SCENES = {hero:'hero',terrain:'rainier',conditions:'weather'};
// Load scene, in seconds: flat map, the ground rises in low detail, tiles sharpen, then the trail and summit label.
const LOAD = {rise:[.7,2.3],sharp:[2.7,6.3],trail:[6.3,7.5],end:7.7};

const datasets = new Map();
export function loadMountain(name,stages) {
  const key=name+(stages?'+stages':'');
  if (!datasets.has(key)) datasets.set(key,new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./terrain-worker.js',import.meta.url));
    worker.onmessage=({data})=>{ worker.terminate(); data.error?reject(Error(data.error)):resolve(data.tiles); };
    worker.onerror=e=>{worker.terminate(); reject(Error(e.message));};
    worker.postMessage(stages?{name,stages:true}:name);
  }));
  return datasets.get(key);
}
async function loadImage(file) {
  const img=new Image();
  img.src=new URL(file,import.meta.url);
  await img.decode();
  if (typeof createImageBitmap==='function' && matchMedia('(max-width:650px)').matches) {
    return createImageBitmap(img,{resizeWidth:1024,resizeHeight:1024,resizeQuality:'high'}).catch(()=>img);
  }
  return img;
}
function multiply(a,b) {
  const out=new Float32Array(16);
  for(let c=0;c<4;c++) for(let r=0;r<4;r++)
    for(let i=0;i<4;i++) out[c*4+r]+=a[i*4+r]*b[c*4+i];
  return out;
}
export function camera(eye,center,aspect,fov,near) {
  let [x,y,z]=eye.map((v,i)=>v-center[i]);
  const length=Math.hypot(x,y,z); x/=length; y/=length; z/=length;
  const horizontal=Math.hypot(x,z),rx=z/horizontal,rz=-x/horizontal;
  const ux=y*rz,uy=horizontal,uz=-y*rx;
  const view=[rx,ux,x,0,0,uy,y,0,rz,uz,z,0,-rx*eye[0]-rz*eye[2],
    -ux*eye[0]-uy*eye[1]-uz*eye[2],-x*eye[0]-y*eye[1]-z*eye[2],1];
  const f=1/Math.tan(fov/2), far=30;
  return multiply([f/aspect,0,0,0,0,f,0,0,0,0,(far+near)/(near-far),-1,0,0,2*near*far/(near-far),0],view);
}
// Sharp on high-density screens, but never more than about 2.4 million pixels per canvas.
export function pixelRatio(w,h) {
  return Math.max(1,Math.min(devicePixelRatio||1,2,Math.sqrt(2.4e6/Math.max(1,w*h))));
}
export function program(gl,vertex,fragment,uniforms) {
  const p=gl.createProgram();
  for(const [type,source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]) {
    const s=gl.createShader(type); gl.shaderSource(s,'#version 300 es\n'+source); gl.compileShader(s);
    gl.attachShader(p,s); gl.deleteShader(s);
  }
  gl.linkProgram(p);
  return {p,uniforms};
}
export async function finishPrograms(gl,programs) {
  const compiler=gl.getExtension('KHR_parallel_shader_compile');
  while(compiler && programs.some(({p})=>!gl.getProgramParameter(p,compiler.COMPLETION_STATUS_KHR))){
    if(gl.isContextLost())throw Error('Terrain context lost');
    await new Promise(resolve=>setTimeout(resolve,16));
  }
  for(const program of programs){
    if(!gl.getProgramParameter(program.p,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(program.p));
    for(const name of program.uniforms.split(' '))program[name]=gl.getUniformLocation(program.p,name);
  }
}
// "low" is only fed in the load scene: the coarse height, the coarse slope (x, z) and the moment the tile sharpens.
const terrainVertex=`
layout(location=0) in vec3 pos;
layout(location=1) in vec3 normal;
layout(location=2) in vec2 uv;
layout(location=3) in vec4 low;
uniform mat4 matrix;
uniform float stages,rise,sharp;
out vec3 n, world;
out vec2 tex;
out float level;
void main(){
  vec3 p=pos,nn=normal;
  level=pos.y;
  if(stages>.5){
    float s=smoothstep(0.,1.,(sharp*1.3-low.w)/.3);
    level=mix(low.x,pos.y,s);
    p.y=.05+(level-.05)*rise;
    nn=vec3(mix(low.y,normal.x,s)*rise,max(normal.y,1e-5),mix(low.z,normal.z,s)*rise);
  }
  n=nn;world=p;tex=uv;gl_Position=matrix*vec4(p,1.);
}`;
const terrainFragment=`
precision highp float;
in vec3 n,world;
in vec2 tex;
in float level;
uniform vec3 light,detailBounds,eye;
uniform vec4 haze;
uniform float metres,satellite,detailMix,detail,fog,contourScale;
uniform sampler2D photo,widePhoto;
uniform float watchFace,day;
// Trail temperature: feet = tempA*level + tempB, then the same lapse as the readout, coloured with the app's ramp
// (blue 32°F, teal 46°F, tan 62°F, red 80°F) stretched over the range in view, as the app's Auto scale does.
uniform float tempOn,tempA,tempB,tempLo,tempHi;
out vec4 color;
// A contour line a fixed number of pixels wide, fading out where lines would crowd into a solid band.
float iso(float k,float width){
  float f=abs(fract(k-.5)-.5),w=max(fwidth(k),1e-5);
  return (1.-smoothstep(width*.5,width*.5+1.,f/w))*(1.-smoothstep(.34,.7,w));
}
void main(){
  vec3 N=normalize(n);
  float facing=dot(N,light),d=max(facing,0.),h=clamp(level/.6,0.,1.),wall=1.-smoothstep(.15,.4,abs(N.y));
  // Key light with a height lift, a cool fill from the sky in the shade, and a warm edge on high lit faces.
  float key=pow(d,1.45)*(.5+.5*h);
  vec3 c=mix(mix(vec3(.045,.065,.135),vec3(.30,.40,.50),day),mix(vec3(.74,.75,.78),vec3(.99,.97,.90),day),key);
  c+=vec3(.035,.07,.085)*(facing*.5+.5)*(1.-key)*max(N.y,0.);
  c+=vec3(.09,.06,.015)*pow(d,6.)*smoothstep(.5,1.,h);
  c*=mix(1.,.86,smoothstep(.55,.2,N.y)*(1.-wall));
  if(tempOn>0.){
    float T=68.-(tempA*level+tempB-8330.)*.0035,k=clamp((T-tempLo)/max(tempHi-tempLo,1.),0.,1.);
    vec3 blue=vec3(107.,174.,214.)/255.,teal=vec3(166.,216.,232.)/255.,tan=vec3(246.,214.,184.)/255.,red=vec3(230.,126.,102.)/255.;
    vec3 r=k<1./3.?mix(blue,teal,k*3.):k<2./3.?mix(teal,tan,k*3.-1.):mix(tan,red,k*3.-2.);
    c=mix(c,(c*1.25+.06)*r*1.55,.82*tempOn*(1.-wall));
  }
  float m=(level-.05)*metres;
  float minor=iso(m/(mix(80.,40.,watchFace)*contourScale),1.)*.3*(.35+.65*d);
  float index=iso(m/(mix(400.,200.,watchFace)*contourScale),1.5)*.42;
  c=mix(c,mix(vec3(.90,.92,.98),vec3(.50,.34,.20),day),max(minor,index)*(1.-wall));
  c=mix(c,mix(vec3(.07,.09,.17),vec3(.42,.47,.55),day)+vec3(.05)*iso(m/100.,1.),wall);
  if(satellite>0.){
    vec3 imageColor=texture(photo,tex).rgb;
    if(detail>.5){
      vec2 edge=min(tex,1.-tex);
      imageColor=mix(texture(widePhoto,(world.xz+1.)*.5).rgb,imageColor,smoothstep(.012,.12,min(edge.x,edge.y)));
    }
    imageColor=imageColor*(.7+.42*d)+vec3(.02,.035,.045)*(1.-d);
    c=mix(c,imageColor,satellite*(1.-wall));
  }
  if(watchFace>.5) c=mix(vec3(.10,.14,.13),c,.42);
  // Complementary coverage keeps both registered DEMs opaque through the hand-off.
  if(detailMix>0. && all(lessThanEqual(abs(world.xz-detailBounds.xy),vec2(detailBounds.z*(detail>.5?1.:.985))))){
    float noise=fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))));
    if((detail>.5)!=(noise<detailMix))discard;
  }
  // Haze with distance.
  if(fog>0.) c=mix(c,haze.rgb,(1.-exp(-distance(world,eye)*fog))*haze.a);
  color=vec4(c,1.);
}`;
const skyVertex=`
out vec2 ndc;
void main(){ndc=vec2(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.);gl_Position=vec4(ndc,1.,1.);}`;
const skyFragment=`
precision highp float;
in vec2 ndc;
uniform float horizon,tanHalf;
uniform vec3 top,low,ground;
out vec4 color;
void main(){
  float up=atan((ndc.y-horizon)*tanHalf);
  vec3 c=mix(low,top,pow(smoothstep(0.,.5,up),.62));
  c=mix(ground,c,smoothstep(-.012,.012,up));
  c+=vec3(.2,.17,.09)*exp(-abs(up)*14.)*(1.-.3*abs(ndc.x));
  float noise=fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))));
  color=vec4(c+(noise-.5)/255.,1.);
}`;
const routeVertex=`
layout(location=0) in vec3 pos;
layout(location=1) in vec3 tangent;
layout(location=2) in vec2 route;
uniform mat4 matrix;
uniform vec2 size;
uniform float width;
out vec2 along;
void main(){
  vec4 p=matrix*vec4(pos,1.),v=matrix*vec4(tangent,0.);
  vec2 dir=(v.xy*p.w-p.xy*v.w)*size;
  vec2 norm=vec2(-dir.y,dir.x)/max(length(dir),.000001);
  p.xy+=norm*route.y*width*2./size*p.w;
  gl_Position=p; along=route;
}`;
// Passes: a dark casing under the line, a soft glow, the line itself, and the dashed route still ahead.
const routeFragment=`
precision highp float;
in vec2 along;
uniform float progress, ahead, glow, chase, casing;
out vec4 color;
void main(){
  float walked=step(along.x,progress);
  if(chase>.5)walked=1.-walked;
  float side=abs(along.y);
  if(ahead>.5){
    if(walked>.5 || fract(along.x*80.)>.58)discard;
    color=vec4(vec3(.80,.91,.80),.56*(1.-smoothstep(.55,1.,side)));
  }else{
    if(walked<.5)discard;
    if(casing>.5)color=vec4(.07,.09,.2,.5*(1.-smoothstep(.6,1.,side)));
    else if(glow>.5)color=vec4(1.,.80,.36,.3*(1.-side)*(1.-side));
    else color=vec4(mix(vec3(1.,.93,.70),vec3(1.,.80,.36),smoothstep(0.,.7,side)),1.-smoothstep(.62,1.,side));
  }
}`;

function upload(gl,tile,image) {
  function buffer(target,data) {
    gl.bindBuffer(target,gl.createBuffer()); gl.bufferData(target,data,gl.STATIC_DRAW);
  }
  function vao(data) {
    const v=gl.createVertexArray(); gl.bindVertexArray(v);
    buffer(gl.ARRAY_BUFFER,data);
    [3,3,2].forEach((size,i)=>{
      gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i,size,gl.FLOAT,false,32,i*12);
    });
    return v;
  }
  const surface=vao(tile.vertices);
  if(tile.extra){
    buffer(gl.ARRAY_BUFFER,tile.extra);
    gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3,4,gl.FLOAT,false,16,0);
  }
  buffer(gl.ELEMENT_ARRAY_BUFFER,tile.indices);
  const ribbon=vao(tile.strip);
  const texture=gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D,texture);
  if(image) gl.texImage2D(gl.TEXTURE_2D,0,gl.RGB,gl.RGB,gl.UNSIGNED_BYTE,image);
  else gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([255,255,255,255]));
  gl.generateMipmap(gl.TEXTURE_2D);
  for(const axis of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D,axis,gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
  if(image){
    const sharper=gl.getExtension('EXT_texture_filter_anisotropic');
    if(sharper)gl.texParameterf(gl.TEXTURE_2D,sharper.TEXTURE_MAX_ANISOTROPY_EXT,Math.min(4,gl.getParameter(sharper.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
  }
  return {...tile,surface,ribbon,texture};
}
export function pointAt(trail,t) {
  let lo=0,hi=trail.length-1;
  while(hi-lo>1){const mid=(lo+hi)>>1; if(trail[mid][4]<t)lo=mid;else hi=mid;}
  const a=trail[lo],b=trail[hi],f=clamp01((t-a[4])/Math.max(1e-9,b[4]-a[4]));
  return a.map((v,i)=>mix(v,b[i],f));
}

export function selectStyle(pill,satellite) {
  if(!pill||pill.classList.contains('satellite')===satellite)return;
  pill.classList.toggle('satellite',satellite);
  pill.querySelectorAll('button').forEach(button=>button.setAttribute('aria-pressed',String((button.value==='satellite')===satellite)));
}

// options.scene: 'hero' | 'rainier' | 'weather' | 'watch' | 'load'. Without it, the section id decides (landing page).
// options.onStage(index): load scene only; 0 flat map, 1 low detail, 2 sharpening, 3 sharp.
export async function prepareTerrain(section,options={}) {
  const kind=options.scene||SCENES[section.id]||'hero';
  const hero=kind==='hero',rain=kind==='rainier',watch=kind==='watch',weather=kind==='weather',load=kind==='load';
  const name=rain?'rainier':weather||load?'whitney':'gorgonio';
  const art=section.matches('.mountain-view')?section:section.querySelector('.mountain-view');
  const canvas=art.querySelector('.surface'),labels=art.querySelector('.labels');
  const gl=canvas.getContext('webgl2',{antialias:true,alpha:!load,powerPreference:'low-power'});
  if(!gl) return null;
  const terr=program(gl,terrainVertex,terrainFragment,'matrix light detailBounds eye haze metres satellite detailMix detail fog contourScale widePhoto watchFace stages rise sharp tempOn tempA tempB tempLo tempHi day');
  const rib=program(gl,routeVertex,routeFragment,'matrix size width progress ahead glow chase casing');
  const sky=load?program(gl,skyVertex,skyFragment,'horizon tanHalf top low ground'):null;
  const compiling=finishPrograms(gl,sky?[terr,rib,sky]:[terr,rib]);
  const [tiles,images]=await Promise.all([loadMountain(name,load),rain?Promise.all(['rainier-sat.webp','skyline-sat.webp'].map(loadImage)):[],compiling]);
  const main=upload(gl,tiles[0],images[0]), detail=rain?upload(gl,tiles[1],images[1]):null;
  for(const image of images)image.close?.();
  const data=detail||main, trail=data.trail, start=trail[0], summit=trail.at(-1);
  const family=getComputedStyle(art).fontFamily;
  const g=labels.getContext('2d'),rose=section.querySelector('#compassRose');
  const pill=section.querySelector('.map-style');
  const altitude=weather?section.querySelector('#alt'):null,temperature=weather?section.querySelector('#temp'):null;
  let plain=null,empty=null,ground=null;
  if(load){
    // A wide, flat apron at the lowest elevation, so the ground runs on into the haze beyond the data.
    plain=gl.createVertexArray();gl.bindVertexArray(plain);
    gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([[-40,-40],[40,-40],[-40,40],[40,40]].flatMap(([x,z])=>[x,.049,z,0,1,0,0,0])),gl.STATIC_DRAW);
    [3,3,2].forEach((size,i)=>{gl.enableVertexAttribArray(i);gl.vertexAttribPointer(i,size,gl.FLOAT,false,32,i*12);});
    empty=gl.createVertexArray();
    const n=main.size,heights=main.heights;
    ground=(x,z)=>{
      const u=Math.min(n-1.0001,Math.max(0,(x+1)*(n-1)/2)),v=Math.min(n-1.0001,Math.max(0,(z+1)*(n-1)/2));
      const i=Math.floor(u),j=Math.floor(v),a=j*n+i,f=u-i,k=v-j;
      return (1-k)*(heights[a]*(1-f)+heights[a+1]*f)+k*(heights[a+n]*(1-f)+heights[a+n+1]*f);
    };
  }
  let W=0,H=0,ratio=0,visible=false,last=0,dead=false,stage=-1;
  // After its animation, the hero and the Rainier scene can be turned by dragging: offsets on the scripted camera.
  const orbitable=hero||rain,orbit={yaw:0,pitch:0};let dragOn=false,drag=null,queued=0;
  // Once it can be dragged, a click on a waypoint (or the trailhead) pins its label; another click unpins it.
  let spots=[];const pinned=new Set();const sides=new Map();
  function resize() {
    const w=art.clientWidth,h=art.clientHeight,d=pixelRatio(w,h);
    if(w===W&&h===H&&d===ratio)return false;
    W=w;H=h;ratio=d;
    for(const c of [canvas,labels]){c.width=Math.round(w*d);c.height=Math.round(h*d);}
    return true;
  }
  function draw(p) {
    if(dead||!W||!H)return;
    last=p;
    const seconds=p*LOAD.end;
    const zoom=rain?glide(p,.48,.76):0;
    const sat=rain?phase(p,.34,.49):0;
    const handoff=rain?phase(p,.60,.68):0;
    const t=load?phase(seconds,LOAD.trail[0],LOAD.trail[1]):rain?phase(p,.64,1):smooth(p), tip=pointAt(trail,t);
    const aspect=W/H;let pitch=hero?mix(.43,.59,t):rain?mix(.52,.77,zoom):.69;
    let yaw=hero?(-80+170*t)*Math.PI/180:rain?mix(-.48+.55*ease(p/.47),1.08,zoom):.38+.08*t;
    if(orbitable){yaw+=orbit.yaw;pitch=Math.min(.95,Math.max(.3,pitch+orbit.pitch));}// turn freely, tilt only slightly
    const center=[0,hero?.22:.20,0];
    let dist=(hero?3.4:3.55)*Math.max(1,1.25/aspect),fov=.73,near=.012;
    if(rain) {
      center[0]=detail.dx*zoom;center[2]=detail.dz*zoom;
      center[1]=mix(.23,(start[1]+summit[1])/2,zoom);
      dist*=Math.pow(detail.scale*.78,zoom);
    }
    // Whitney: start behind the Portal looking up the trail (trailhead just left of centre), turn the mountain slowly
    // counterclockwise while the camera rises, and end framing the switchbacks just below the summit.
    if(weather){
      const e=ease(p),th=pointAt(trail,0),ns=pointAt(trail,.9);
      pitch=mix(.74,.98,e);yaw=mix(1.72,1.08,e);
      const rx=Math.cos(yaw),rz=-Math.sin(yaw),side=mix(.22,.02,e);
      const k=mix(.42,1,e);center[0]=mix(th[0],ns[0],k)+rx*side;center[2]=mix(th[2],ns[2],k)+rz*side;center[1]=mix(th[1],ns[1],k);
      dist*=mix(.82,.5,e);
    }
    const eye=[center[0]+Math.sin(yaw)*Math.cos(pitch)*dist,center[1]+Math.sin(pitch)*dist,center[2]+Math.cos(yaw)*Math.cos(pitch)*dist];
    if(watch) {
      const a=pointAt(trail,clamp01(t-.006)),b=pointAt(trail,clamp01(t+.018));
      const dx=b[0]-a[0],dz=b[2]-a[2],len=Math.hypot(dx,dz)||1;
      eye.splice(0,3,tip[0]-.075*dx/len,tip[1]+.075,tip[2]-.075*dz/len);
      center.splice(0,3,tip[0]+.055*dx/len,tip[1]-.008,tip[2]+.055*dz/len);
      fov=.99;near=.004;
    }
    // Load scene: from the north-east above the canyon, looking up to the crest. It starts steeper over the flat
    // map, then eases down to a low, oblique view with the horizon in frame as the ground rises.
    const rise=load?phase(seconds,LOAD.rise[0],LOAD.rise[1]):1;
    const sharp=load?clamp01((seconds-LOAD.sharp[0])/(LOAD.sharp[1]-LOAD.sharp[0])):1;
    if(load){
      const settle=glide(seconds,LOAD.rise[0],LOAD.rise[1]+1.2),tall=clamp01((1.25-aspect)/.6),push=ease(p);
      eye.splice(0,3,mix(.5,.64,settle)-.04*push,mix(1.25,.8,settle),mix(-.75,-.94,settle)+.04*push);
      eye[1]=Math.max(eye[1],ground(eye[0],eye[2])*rise+.08);
      center.splice(0,3,mix(-.1,-.55,settle),mix(.05,.5,settle)+.05*tall,mix(-.05,.2,settle));
      fov=mix(.7,.95,tall);near=.02;
    }
    const M=camera(eye,center,aspect,fov,near);
    gl.viewport(0,0,canvas.width,canvas.height);
    if(load){
      const tanHalf=Math.tan(fov/2),down=Math.atan2(eye[1]-center[1],Math.hypot(eye[0]-center[0],eye[2]-center[2]));
      gl.disable(gl.DEPTH_TEST);gl.disable(gl.BLEND);gl.depthMask(false);
      gl.useProgram(sky.p);gl.bindVertexArray(empty);
      gl.uniform1f(sky.horizon,Math.tan(down)/tanHalf);gl.uniform1f(sky.tanHalf,tanHalf);
      gl.uniform3f(sky.top,.09,.13,.29);gl.uniform3f(sky.low,.62,.50,.58);gl.uniform3f(sky.ground,.27,.29,.44);
      gl.drawArrays(gl.TRIANGLES,0,3);
      gl.depthMask(true);gl.clear(gl.DEPTH_BUFFER_BIT);
    }else{
      if(watch)gl.clearColor(.17,.21,.25,1);else gl.clearColor(0,0,0,0);
      gl.depthMask(true);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
    }
    gl.enable(gl.DEPTH_TEST);gl.depthFunc(gl.LEQUAL);gl.disable(gl.BLEND);
    gl.useProgram(terr.p);gl.uniformMatrix4fv(terr.matrix,false,M);
    if(load)gl.uniform3f(terr.light,.48,.6,.64);
    else gl.uniform3f(terr.light,Math.sin(yaw+.9)*.74,.67,Math.cos(yaw+.9)*.74);
    gl.uniform3fv(terr.eye,eye);
    // Distance haze: toward the sky in the horizon scenes, toward the dark backdrop for the floating blocks.
    if(load){gl.uniform1f(terr.fog,.3);gl.uniform4f(terr.haze,.27,.29,.44,.82);}
    else if(watch){gl.uniform1f(terr.fog,.7);gl.uniform4f(terr.haze,.17,.21,.25,.85);}
    else if(options.day){gl.uniform1f(terr.fog,.10);gl.uniform4f(terr.haze,.72,.84,.91,.6);}
    else{gl.uniform1f(terr.fog,.16);gl.uniform4f(terr.haze,.07,.10,.21,.62);}
    gl.uniform1f(terr.metres,main.metres);gl.uniform1f(terr.satellite,sat);
    // The Whitney scene's terrain carries its temperature (portal 8,330 ft, summit 14,505 ft, as the readout).
    if(weather){const a=(14505-8330)/((summit[1]-start[1])||1);gl.uniform1f(terr.tempOn,phase(p,0,.12));gl.uniform1f(terr.tempA,a);gl.uniform1f(terr.tempB,8330-a*start[1]);gl.uniform1f(terr.tempLo,46);gl.uniform1f(terr.tempHi,68);}
    else gl.uniform1f(terr.tempOn,0);
    gl.uniform1f(terr.contourScale,1);gl.uniform1f(terr.day,options.day?1:0);
    gl.uniform1f(terr.detailMix,handoff);gl.uniform1f(terr.watchFace,watch?1:0);
    gl.uniform1f(terr.stages,0);gl.uniform1f(terr.rise,rise);gl.uniform1f(terr.sharp,sharp);
    gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_2D,main.texture);gl.uniform1i(terr.widePhoto,1);
    gl.activeTexture(gl.TEXTURE0);
    if(detail)gl.uniform3f(terr.detailBounds,detail.dx,detail.dz,detail.scale);
    if(load){
      gl.uniform1f(terr.detail,0);gl.bindTexture(gl.TEXTURE_2D,main.texture);
      gl.bindVertexArray(plain);gl.depthMask(false);gl.drawArrays(gl.TRIANGLE_STRIP,0,4);gl.depthMask(true);
      gl.uniform1f(terr.stages,1);
    }
    function surface(tile,isDetail) {
      gl.uniform1f(terr.detail,isDetail?1:0);gl.bindTexture(gl.TEXTURE_2D,tile.texture);
      gl.bindVertexArray(tile.surface);
      gl.drawElements(gl.TRIANGLES,isDetail||load?tile.surfaceCount:tile.indices.length,gl.UNSIGNED_SHORT,0);
    }
    surface(main,false);
    if(handoff>0) surface(detail,true);
    if(load?t>0:(!rain||p>.64)) {
      gl.bindVertexArray(data.ribbon);gl.useProgram(rib.p);gl.uniformMatrix4fv(rib.matrix,false,M);
      gl.uniform2f(rib.size,W,H);gl.uniform1f(rib.progress,t);gl.uniform1f(rib.chase,watch?1:0);
      gl.enable(gl.BLEND);gl.blendFuncSeparate(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA,gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      function ribbon(width,ahead,glow,casing) {
        gl.uniform1f(rib.width,width);gl.uniform1f(rib.ahead,ahead);gl.uniform1f(rib.glow,glow);gl.uniform1f(rib.casing,casing?1:0);
        gl.drawArrays(gl.TRIANGLE_STRIP,0,trail.length*2);
      }
      if(weather||watch)ribbon(1.2,1,0);
      ribbon(3.6,0,0,true);ribbon(7,0,1);ribbon(1.9,0,0);
    }
    const project=([x,y,z])=>{
      const w=M[3]*x+M[7]*y+M[11]*z+M[15];
      return [(1+(M[0]*x+M[4]*y+M[8]*z+M[12])/w)*W/2,(1-(M[1]*x+M[5]*y+M[9]*z+M[13])/w)*H/2];
    };
    g.setTransform(ratio,0,0,ratio,0,0);g.clearRect(0,0,W,H);
    function label(pos,text,above=true,accent='#fff') {
      const [x,y]=project(pos);g.font='600 12.5px '+family;
      const alpha=g.globalAlpha,w=Math.ceil(g.measureText(text).width)+18;
      // Each label keeps its side of the point and moves only once the point is well past the middle: near the middle
      // it jumped sides back and forth as the camera turned, which read as a flash.
      let right=sides.get(text);if(right===undefined||(right&&x>W*.62)||(!right&&x<W*.38))sides.set(text,right=x<W/2);
      const bx=Math.round(Math.max(4,Math.min(W-w-4,x+(right?12:-w-12))));
      const by=Math.round(Math.max(4,Math.min(H-26,y+(above?-37:16))));
      const ax=Math.max(bx+8,Math.min(bx+w-8,x)),ay=by+(above?22:0);
      g.strokeStyle=accent;g.lineWidth=1;g.globalAlpha=alpha*.75;g.beginPath();g.moveTo(x,y);g.lineTo(ax,ay);g.stroke();
      g.globalAlpha=alpha;
      g.shadowColor='rgba(0,0,0,.35)';g.shadowBlur=8;g.shadowOffsetY=2;
      g.fillStyle='rgba(22,32,68,.92)';g.beginPath();g.roundRect(bx,by,w,22,6);g.fill();
      g.shadowColor='transparent';g.shadowBlur=0;g.shadowOffsetY=0;
            g.globalAlpha=alpha;g.fillStyle=accent;g.fillText(text,bx+9,by+15);
    }
    function dot(pos,r,color,stroke) {
      const [x,y]=project(pos);g.beginPath();g.arc(x,y,r,0,2*Math.PI);g.fillStyle=color;g.fill();
      if(stroke){g.strokeStyle=stroke;g.lineWidth=2;g.stroke();}
    }
    if(hero){
      if(rose)rose.style.transform='rotate('+(-yaw*180/Math.PI)+'deg)';
      spots=[];const [sx,sy]=project(start);spots.push({x:sx,y:sy,k:'start'});
      if(t<.09||pinned.has('start'))label(start,'Vivian Creek trailhead  6,300 ft',false);
      for(const [name,i] of main.wp) {
        const wp=trail[i],passed=t>=wp[4];
        dot(wp,3.5,passed?'#ffcc5c':'#1c2a55','#fff');
        // Each name holds fully while the hiker is near it, then fades slowly (it flashed by before).
        const [px,py]=project(wp);spots.push({x:px,y:py,k:i});
        const a=dragOn&&pinned.has(i)?1:1-smooth(Math.min(1,Math.max(0,(Math.abs(t-wp[4])-.05)/.09)));
        if(a>.01){g.globalAlpha=a;label(wp,name+'  '+number(Math.round(feet(wp[3])/10)*10)+' ft');g.globalAlpha=1;}
      }
      if(t>.92)label(summit,'San Gorgonio  11,503 ft');
    }
    if(rain){
      selectStyle(pill,sat>=.5);
      if(p>.65){
        g.globalAlpha=phase(p,.65,.74);
        label(start,'Paradise  '+number(Math.round(feet(start[3])/10)*10)+' ft',false);
        label(summit,'Panorama Point  '+number(Math.round(feet(summit[3])/10)*10)+' ft');
        g.globalAlpha=1;
      }
    }
    if(weather){
      const h=feet(tip[3])+mix(8330-feet(start[3]),14505-feet(summit[3]),t);
      if(altitude)altitude.textContent=number(h)+' ft';
      if(temperature)temperature.textContent=Math.round(68-(h-8330)*.0035)+'°F';
      if(t===1)label(summit,'Mt. Whitney  14,505 ft');
    }
    if(load){
      const shown=phase(seconds,LOAD.trail[1]-.5,LOAD.trail[1]);
      if(shown>0){
        g.globalAlpha=shown;dot(summit,3.5,'#f4fbf1','#d3a84f');
        label(summit,'Mt. Whitney  14,505 ft');g.globalAlpha=1;
      }
      const now=seconds<LOAD.rise[0]?0:seconds<LOAD.sharp[0]+.2?1:seconds<LOAD.sharp[1]?2:3;
      if(now!==stage){stage=now;options.onStage?.(now);}
    }
    if(watch){
      const [x,y]=project(tip);g.fillStyle='white';g.strokeStyle='#263a2d';g.lineWidth=2;
      g.beginPath();g.moveTo(x,y-9);g.lineTo(x+7,y+6);g.lineTo(x,y+3);g.lineTo(x-7,y+6);g.closePath();g.fill();g.stroke();
      const next=main.wp.find(([,i])=>trail[i][4]>t+.009);
      const stop=next?trail[next[1]]:summit,mi=m=>(m/1609.344).toFixed(1)+' mi';
      const mins=Math.round(t*data.length/1609.344*32);
      const values={wpName:next?next[0]:'San Gorgonio',wpDist:mi((stop[4]-t)*data.length),wpClimb:'↑'+number(Math.max(0,feet(stop[3]-tip[3])))+' ft',wHeight:number(feet(tip[3]))+' ft',wTime:Math.floor(mins/60)+':'+String(mins%60).padStart(2,'0'),wToGo:mi((1-t)*data.length)};
      for(const [id,value] of Object.entries(values)){const el=document.getElementById(id);if(el)el.textContent=value;}
    } else if(load?false:(!rain||p>.65)){
      dot(tip,11,'rgba(255,204,92,.28)');dot(tip,4.5,'#fff','#e0982a');
    }
    art.classList.add('rendered');
  }
  new ResizeObserver(()=>{if(visible&&resize())draw(last);}).observe(art);
  canvas.addEventListener('webglcontextlost',()=>{dead=true;art.classList.remove('rendered');});
  const hint=orbitable?Object.assign(document.createElement('span'),{className:'drag-hint',textContent:kind==='hero'?'Drag to turn, tap a waypoint':'Drag to turn'}):null;
  if(hint){hint.setAttribute('aria-hidden','true');art.append(hint);}
  const redraw=()=>{if(!queued)queued=requestAnimationFrame(()=>{queued=0;draw(last);});};
  if(orbitable){
    const spotAt=e=>{const r=art.getBoundingClientRect(),x=e.clientX-r.left,y=e.clientY-r.top;let best=null,d=16;for(const s of spots){const k=Math.hypot(s.x-x,s.y-y);if(k<d){d=k;best=s;}}return best;};
    art.addEventListener('pointerdown',e=>{if(!dragOn||e.button>0)return;drag={x:e.clientX,y:e.clientY,id:e.pointerId,moved:0};art.setPointerCapture(e.pointerId);art.classList.add('dragging');hint?.classList.add('used');});
    art.addEventListener('pointermove',e=>{if(!drag){if(dragOn&&e.pointerType==='mouse')art.style.cursor=spotAt(e)?'pointer':'';return;}if(e.pointerId!==drag.id)return;drag.moved+=Math.hypot(e.clientX-drag.x,e.clientY-drag.y);
      orbit.yaw-=(e.clientX-drag.x)*.006;orbit.pitch=Math.min(.14,Math.max(-.1,orbit.pitch+(e.clientY-drag.y)*.002));drag.x=e.clientX;drag.y=e.clientY;redraw();});
    const end=e=>{if(drag&&e.pointerId===drag.id){const click=e.type==='pointerup'&&drag.moved<5;drag=null;art.classList.remove('dragging');
      if(click){const s=spotAt(e);if(s){pinned.has(s.k)?pinned.delete(s.k):pinned.add(s.k);redraw();}}}};
    art.addEventListener('pointerup',end);art.addEventListener('pointercancel',end);
  }
  // On: the finished scene can be dragged. Off (a replay): the scripted camera again.
  function interactive(on){on=!!on&&orbitable;if(on===dragOn)return;dragOn=on;art.classList.toggle('draggable',on);
    if(!on){orbit.yaw=orbit.pitch=0;drag=null;pinned.clear();art.style.cursor='';art.classList.remove('dragging');}}
  return {draw,interactive,show(value){visible=value;if(value)resize();}};
}
