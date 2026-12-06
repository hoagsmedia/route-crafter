const clamp01 = t => Math.max(0, Math.min(1,t));
const mix = (a,b,t) => a+(b-a)*t;
const smooth = t => { t=clamp01(t); return t*t*(3-2*t); };
const phase = (t,a,b) => smooth((t-a)/(b-a));
const feet = m => m*3.28084;
const number = n => Math.round(n).toLocaleString('en-US');

const datasets = new Map();
function loadMountain(name) {
  if (!datasets.has(name)) datasets.set(name,new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./terrain-worker.js',import.meta.url));
    worker.onmessage=({data})=>{ worker.terminate(); data.error?reject(Error(data.error)):resolve(data.tiles); };
    worker.onerror=e=>{worker.terminate(); reject(Error(e.message));};
    worker.postMessage(name);
  }));
  return datasets.get(name);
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
function camera(eye,center,aspect,fov,near) {
  let [x,y,z]=eye.map((v,i)=>v-center[i]);
  const length=Math.hypot(x,y,z); x/=length; y/=length; z/=length;
  const horizontal=Math.hypot(x,z),rx=z/horizontal,rz=-x/horizontal;
  const ux=y*rz,uy=horizontal,uz=-y*rx;
  const view=[rx,ux,x,0,0,uy,y,0,rz,uz,z,0,-rx*eye[0]-rz*eye[2],
    -ux*eye[0]-uy*eye[1]-uz*eye[2],-x*eye[0]-y*eye[1]-z*eye[2],1];
  const f=1/Math.tan(fov/2), far=30;
  return multiply([f/aspect,0,0,0,0,f,0,0,0,0,(far+near)/(near-far),-1,0,0,2*near*far/(near-far),0],view);
}
function program(gl,vertex,fragment,uniforms) {
  const p=gl.createProgram();
  for(const [type,source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]) {
    const s=gl.createShader(type); gl.shaderSource(s,'#version 300 es\n'+source); gl.compileShader(s);
    gl.attachShader(p,s); gl.deleteShader(s);
  }
  gl.linkProgram(p);
  return {p,uniforms};
}
async function finishPrograms(gl,programs) {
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
const terrainVertex=`
layout(location=0) in vec3 pos;
layout(location=1) in vec3 normal;
layout(location=2) in vec2 uv;
uniform mat4 matrix;
out vec3 n, world;
out vec2 tex;
void main(){n=normalize(normal);world=pos;tex=uv;gl_Position=matrix*vec4(pos,1.);}`;
const terrainFragment=`
precision highp float;
in vec3 n,world;
in vec2 tex;
uniform vec3 light,detailBounds;
uniform float metres,satellite,detailMix,detail;
uniform sampler2D photo,widePhoto;
uniform float watchFace;
out vec4 color;
float iso(float k){float f=fract(k);return 1.-clamp(min(f,1.-f)/max(fwidth(k),1e-4)-.25,0.,1.);}
void main(){
  vec3 N=normalize(n);
  float d=max(dot(N,light),0.),h=clamp(world.y/.6,0.,1.),wall=1.-smoothstep(.15,.4,abs(N.y));
  vec3 c=mix(vec3(.05,.075,.068),vec3(.64,.7,.61),pow(d,1.5)*(.5+.5*h));
  float m=(world.y-.05)*metres;
  c=mix(c,vec3(.86,.92,.84),(iso(m/mix(80.,40.,watchFace))*.32*(.35+.65*d)+iso(m/mix(400.,200.,watchFace))*.34)*(1.-wall));
  c=mix(c,vec3(.07,.1,.09)+vec3(.05)*iso(m/100.),wall);
  if(satellite>0.){
    vec3 imageColor=texture(photo,tex).rgb;
    if(detail>.5){
      vec2 edge=min(tex,1.-tex);
      imageColor=mix(texture(widePhoto,(world.xz+1.)*.5).rgb,imageColor,smoothstep(.012,.12,min(edge.x,edge.y)));
    }
    c=mix(c,imageColor*(.83+.17*d),satellite*(1.-wall));
  }
  if(watchFace>.5) c=mix(vec3(.10,.14,.13),c,.42);
  // Complementary coverage keeps both registered DEMs opaque through the hand-off.
  if(detailMix>0. && all(lessThanEqual(abs(world.xz-detailBounds.xy),vec2(detailBounds.z*(detail>.5?1.:.985))))){
    float noise=fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))));
    if((detail>.5)!=(noise<detailMix))discard;
  }
  color=vec4(c,1.);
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
const routeFragment=`
precision highp float;
in vec2 along;
uniform float progress, ahead, glow, chase;
out vec4 color;
void main(){
  float walked=step(along.x,progress);
  if(chase>.5)walked=1.-walked;
  float edge=1.-smoothstep(glow>.5?0.:.55,1.,abs(along.y));
  if(ahead>.5){
    if(walked>.5 || fract(along.x*80.)>.58)discard;
    color=vec4(vec3(.80,.91,.80),.52*edge);
  }else{
    if(walked<.5)discard;
    color=vec4(.40,.96,.56,edge*(glow>.5?.28:1.));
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
  buffer(gl.ELEMENT_ARRAY_BUFFER,tile.indices);
  const ribbon=vao(tile.strip);
  const texture=gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D,texture);
  if(image) gl.texImage2D(gl.TEXTURE_2D,0,gl.RGB,gl.RGB,gl.UNSIGNED_BYTE,image);
  else gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([255,255,255,255]));
  gl.generateMipmap(gl.TEXTURE_2D);
  for(const axis of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D,axis,gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
  return {...tile,surface,ribbon,texture};
}
function pointAt(trail,t) {
  let lo=0,hi=trail.length-1;
  while(hi-lo>1){const mid=(lo+hi)>>1; if(trail[mid][4]<t)lo=mid;else hi=mid;}
  const a=trail[lo],b=trail[hi],f=clamp01((t-a[4])/Math.max(1e-9,b[4]-a[4]));
  return a.map((v,i)=>mix(v,b[i],f));
}

export function selectStyle(pill,satellite) {
  if(pill.classList.contains('satellite')===satellite)return;
  pill.classList.toggle('satellite',satellite);
  pill.querySelectorAll('button').forEach(button=>button.setAttribute('aria-pressed',String((button.value==='satellite')===satellite)));
}

export async function prepareTerrain(section) {
  const id=section.id,hero=id==='hero',rain=id==='terrain',watch=id==='wrist',weather=id==='conditions';
  const name=rain?'rainier':weather?'whitney':'gorgonio';
  const art=section.querySelector('.mountain-view');
  const canvas=art.querySelector('.surface'),labels=art.querySelector('.labels');
  const gl=canvas.getContext('webgl2',{antialias:true,alpha:true,powerPreference:'low-power'});
  if(!gl) return null;
  const terr=program(gl,terrainVertex,terrainFragment,'matrix light detailBounds metres satellite detailMix detail widePhoto watchFace');
  const rib=program(gl,routeVertex,routeFragment,'matrix size width progress ahead glow chase');
  const compiling=finishPrograms(gl,[terr,rib]);
  const [tiles,images]=await Promise.all([loadMountain(name),rain?Promise.all(['rainier-sat.jpg','skyline-sat.jpg'].map(loadImage)):[],compiling]);
  const main=upload(gl,tiles[0],images[0]), detail=rain?upload(gl,tiles[1],images[1]):null;
  for(const image of images)image.close?.();
  const data=detail||main, trail=data.trail, start=trail[0], summit=trail.at(-1);
  const g=labels.getContext('2d'),rose=section.querySelector('#compassRose');
  const pill=section.querySelector('.map-style');
  let W=0,H=0,ratio=0,visible=false,last=0,dead=false;
  function resize() {
    const w=art.clientWidth,h=art.clientHeight,d=Math.min(devicePixelRatio||1,1.5);
    if(w===W&&h===H&&d===ratio)return false;
    W=w;H=h;ratio=d;
    for(const c of [canvas,labels]){c.width=Math.round(w*d);c.height=Math.round(h*d);}
    return true;
  }
  function draw(p) {
    if(dead||!W||!H)return;
    last=p;
    const zoom=rain?phase(p,.48,.76):0;
    const sat=rain?phase(p,.34,.49):0;
    const handoff=rain?phase(p,.60,.68):0;
    const t=rain?phase(p,.64,1):smooth(p), tip=pointAt(trail,t);
    const aspect=W/H;let pitch=hero?mix(.43,.59,t):rain?mix(.52,.77,zoom):.69;
    let yaw=hero?(-80+170*t)*Math.PI/180:rain?mix(-.48+.55*smooth(p/.47),1.08,zoom):.38+.08*t;
    const center=[0,hero?.22:.20,0];
    let dist=(hero?3.4:3.55)*Math.max(1,1.25/aspect);
    if(rain) {
      center[0]=detail.dx*zoom;center[2]=detail.dz*zoom;
      center[1]=mix(.23,(start[1]+summit[1])/2,zoom);
      dist*=Math.pow(detail.scale*.78,zoom);
    }
    // Whitney: start behind the Portal looking up the trail (trailhead just left of centre), turn the mountain slowly
    // counterclockwise while the camera rises, and end framing the switchbacks just below the summit.
    if(weather){
      const e=smooth(p),th=pointAt(trail,0),ns=pointAt(trail,.9);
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
    }
    const M=camera(eye,center,aspect,watch?.99:.73,watch?.004:.012);
    gl.viewport(0,0,canvas.width,canvas.height);
    if(watch)gl.clearColor(.17,.21,.25,1);else gl.clearColor(0,0,0,0);
    gl.depthMask(true);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);gl.depthFunc(gl.LEQUAL);gl.disable(gl.BLEND);
    gl.useProgram(terr.p);gl.uniformMatrix4fv(terr.matrix,false,M);
    gl.uniform3f(terr.light,Math.sin(yaw+.9)*.74,.67,Math.cos(yaw+.9)*.74);
    gl.uniform1f(terr.metres,main.metres);gl.uniform1f(terr.satellite,sat);
    gl.uniform1f(terr.detailMix,handoff);gl.uniform1f(terr.watchFace,watch?1:0);
    gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_2D,main.texture);gl.uniform1i(terr.widePhoto,1);
    gl.activeTexture(gl.TEXTURE0);
    if(detail)gl.uniform3f(terr.detailBounds,detail.dx,detail.dz,detail.scale);
    function surface(tile,isDetail) {
      gl.uniform1f(terr.detail,isDetail?1:0);gl.bindTexture(gl.TEXTURE_2D,tile.texture);
      gl.bindVertexArray(tile.surface);
      gl.drawElements(gl.TRIANGLES,isDetail?tile.surfaceCount:tile.indices.length,gl.UNSIGNED_SHORT,0);
    }
    surface(main,false);
    if(handoff>0) surface(detail,true);
    if(!rain||p>.64) {
      gl.bindVertexArray(data.ribbon);gl.useProgram(rib.p);gl.uniformMatrix4fv(rib.matrix,false,M);
      gl.uniform2f(rib.size,W,H);gl.uniform1f(rib.progress,t);gl.uniform1f(rib.chase,watch?1:0);
      gl.enable(gl.BLEND);gl.blendFuncSeparate(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA,gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      function ribbon(width,ahead,glow) {
        gl.uniform1f(rib.width,width);gl.uniform1f(rib.ahead,ahead);gl.uniform1f(rib.glow,glow);
        gl.drawArrays(gl.TRIANGLE_STRIP,0,trail.length*2);
      }
      if(weather||watch)ribbon(1.15,1,0);
      ribbon(5,0,1);ribbon(1.7,0,0);
    }
    const project=([x,y,z])=>{
      const w=M[3]*x+M[7]*y+M[11]*z+M[15];
      return [(1+(M[0]*x+M[4]*y+M[8]*z+M[12])/w)*W/2,(1-(M[1]*x+M[5]*y+M[9]*z+M[13])/w)*H/2];
    };
    g.setTransform(ratio,0,0,ratio,0,0);g.clearRect(0,0,W,H);
    function label(pos,text,above=true,accent='#a2edb7') {
      const [x,y]=project(pos);g.font='600 10px Menlo,monospace';
      const w=g.measureText(text).width+16;
      const bx=Math.max(4,Math.min(W-w-4,x+(x<W/2?12:-w-12)));
      const by=Math.max(4,Math.min(H-24,y+(above?-35:16)));
      g.strokeStyle=accent;g.lineWidth=1;g.beginPath();g.moveTo(x,y);g.lineTo(Math.max(bx+6,Math.min(bx+w-6,x)),by+(above?20:0));g.stroke();
      g.fillStyle='rgba(12,22,17,.9)';g.beginPath();g.roundRect(bx,by,w,20,5);g.fill();
      g.fillStyle=accent;g.fillText(text,bx+8,by+14);
    }
    function dot(pos,r,color,stroke) {
      const [x,y]=project(pos);g.beginPath();g.arc(x,y,r,0,2*Math.PI);g.fillStyle=color;g.fill();
      if(stroke){g.strokeStyle=stroke;g.lineWidth=2;g.stroke();}
    }
    if(hero){
      rose.style.transform='rotate('+(-yaw*180/Math.PI)+'deg)';
      if(t<.09)label(start,'VIVIAN CREEK TRAILHEAD · 6,300 FT',false);
      for(const [name,i] of main.wp) {
        const wp=trail[i],passed=t>=wp[4];
        dot(wp,3.5,passed?'#65e58a':'#1b2c20','#d2e3d3');
        const a=1-smooth(Math.abs(t-wp[4])/.085);
        if(a>.01){g.globalAlpha=a;label(wp,name.toUpperCase()+' · '+number(Math.round(feet(wp[3])/10)*10)+' FT');g.globalAlpha=1;}
      }
      if(t>.92)label(summit,'▲ SAN GORGONIO · 11,503 FT',true,'#efcf8e');
    }
    if(rain){
      selectStyle(pill,sat>=.5);
      if(p>.65){
        g.globalAlpha=phase(p,.65,.74);
        label(start,'PARADISE · '+number(Math.round(feet(start[3])/10)*10)+' FT',false);
        label(summit,'PANORAMA POINT · '+number(Math.round(feet(summit[3])/10)*10)+' FT',true,'#f1d898');
        g.globalAlpha=1;
      }
    }
    if(weather){
      const h=feet(tip[3])+mix(8330-feet(start[3]),14505-feet(summit[3]),t);
      document.getElementById('alt').textContent=number(h)+' ft';
      document.getElementById('temp').textContent=Math.round(68-(h-8330)*.0035)+'°F';
      if(t===1)label(summit,'▲ MT. WHITNEY · 14,505 FT',true,'#efcf8e');
    }
    if(watch){
      const [x,y]=project(tip);g.fillStyle='white';g.strokeStyle='#263a2d';g.lineWidth=2;
      g.beginPath();g.moveTo(x,y-9);g.lineTo(x+7,y+6);g.lineTo(x,y+3);g.lineTo(x-7,y+6);g.closePath();g.fill();g.stroke();
      const next=main.wp.find(([,i])=>trail[i][4]>t+.009);
      const stop=next?trail[next[1]]:summit,mi=m=>(m/1609.344).toFixed(1)+' mi';
      const mins=Math.round(t*data.length/1609.344*32);
      const values={wpName:next?next[0]:'San Gorgonio',wpDist:mi((stop[4]-t)*data.length),wpClimb:'↑'+number(Math.max(0,feet(stop[3]-tip[3])))+' ft',wHeight:number(feet(tip[3]))+' ft',wTime:Math.floor(mins/60)+':'+String(mins%60).padStart(2,'0'),wToGo:mi((1-t)*data.length)};
      for(const [id,value] of Object.entries(values))document.getElementById(id).textContent=value;
    } else if(!rain||p>.65){
      dot(tip,10,'rgba(107,243,148,.25)');dot(tip,4.5,'#f4fbf1',t>.998?'#d3a84f':'#399d57');
    }
    art.classList.add('rendered');
  }
  new ResizeObserver(()=>{if(visible&&resize())draw(last);}).observe(art);
  canvas.addEventListener('webglcontextlost',()=>{dead=true;art.classList.remove('rendered');});
  return {draw,show(value){visible=value;if(value)resize();}};
}
