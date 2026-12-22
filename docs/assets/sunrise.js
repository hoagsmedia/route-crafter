// The landing page's opening scene: the winter-solstice sunrise on San Gorgonio, seen from the south.
// The light is worked out from the elevation data: for every point, how high the sun has to stand before the ridges
// between them let it through. So the summit catches it first and the light comes down the slopes, as it does there.
import {loadMountain,camera,pixelRatio,program,finishPrograms,pointAt} from './terrain.js';
const clamp01=t=>Math.max(0,Math.min(1,t)),mix=(a,b,t)=>a+(b-a)*t;
const smooth=t=>{t=clamp01(t);return t*t*(3-2*t);};
const RAD=Math.PI/180;
export const DAWN={from:-6,to:15};// sun elevation, degrees
const SUN_AZIMUTH=120,EXAGGERATION=1.8,MIST=.135;
const TOWARD=[Math.sin(SUN_AZIMUTH*RAD),-Math.cos(SUN_AZIMUTH*RAD)];// x east, z south

/** The clock at San Gorgonio on December 21 for a sun elevation in degrees (morning, Pacific time). */
export function clock(elevation){
  const lat=34.1*RAD,dec=-23.44*RAD;
  const hour=Math.acos((Math.sin(elevation*RAD)-Math.sin(lat)*Math.sin(dec))/(Math.cos(lat)*Math.cos(dec)))/RAD/15;
  const minutes=Math.round((11.75-hour)*60);
  return Math.floor(minutes/60)+':'+String(minutes%60).padStart(2,'0')+' AM';
}

const landVertex=`
layout(location=0) in vec3 pos;
layout(location=1) in vec3 normal;
layout(location=2) in float horizon;
uniform mat4 matrix;
out vec3 n,world;
out float shade;
void main(){n=normal;world=pos;shade=horizon;gl_Position=matrix*vec4(pos,1.);}`;
const common=`
precision highp float;
uniform vec3 eye,sunColor,ambient,far,mistColor;
uniform float sunTan,sunUp,drift;
float hash(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
float noise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
  return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),f.x),f.y);}
float fbm(vec2 p){float s=0.,a=.5;for(int i=0;i<5;i++){s+=a*noise(p);p=mat2(1.6,1.2,-1.2,1.6)*p;a*=.5;}return s;}
vec3 expose(vec3 c){return mix(c,.72+.28*(1.-exp(-(c-.72)/.28)),step(.72,c));}
float grain(vec2 p){return (fract(52.9829189*fract(dot(p,vec2(.06711056,.00583715))))-.5)/255.;}
vec3 mist(vec2 p){float f=fbm(p*vec2(2.2,3.6)+drift);return mistColor*(.86+.3*f);}
`;
const landFragment=common+`
in vec3 n,world;
in float shade;
uniform vec3 light;
uniform float metres;
out vec4 color;
float iso(float k,float width){float f=abs(fract(k-.5)-.5),w=max(fwidth(k),1e-5);
  return (1.-smoothstep(width*.5,width*.5+1.,f/w))*(1.-smoothstep(.3,.6,w));}
void main(){
  vec3 N=normalize(n);
  float m=(world.y-.05)*metres,rough=fbm(world.xz*38.),fine=fbm(world.xz*150.);
  // Forest on the lower slopes, granite above, winter snow where it is high and not too steep.
  vec3 rock=mix(vec3(.37,.33,.32),vec3(.60,.55,.51),rough),wood=mix(vec3(.10,.15,.14),vec3(.22,.27,.22),fine);
  float tree=1.-smoothstep(900.,1450.,m+(rough-.5)*700.);
  vec3 ground=mix(rock,wood,tree*smoothstep(.25,.6,N.y));
  float snow=smoothstep(1080.,1420.,m+(rough-.5)*760.+(N.y-.62)*900.)*smoothstep(.3,.52,N.y+(fine-.5)*.25);
  ground=mix(ground,vec3(.80,.83,.88),snow);
  float facing=max(dot(N,light),0.);
  float lit=smoothstep(-.035,.045,sunTan-shade)*sunUp;
  vec3 sky=ambient*(.55+.45*N.y)*(1.-.18*(1.-fine));
  vec3 c=ground*(sky+sunColor*lit*(.10+1.08*pow(facing,.9)));
  // A map's contours, barely there: every 200 ft, heavier every 1,000.
  float lines=max(iso(m/60.96,1.)*.10,iso(m/304.8,1.2)*.2);
  c=mix(c,c*1.55+.05,lines);
  float d=distance(world,eye);
  c=mix(c,far,(1.-exp(-max(d-.7,0.)*.34))*.8);
  // The slopes run down into the morning mist.
  float wisps=fbm(world.xz*5.+drift*2.);
  c=mix(c,mist(world.xz),1.-smoothstep(${MIST.toFixed(3)}-.005,${MIST.toFixed(3)}+.075,world.y-(wisps-.5)*.07));
  color=vec4(expose(c)+grain(gl_FragCoord.xy),1.);
}`;
const skyVertex=`
out vec2 ndc;
void main(){ndc=vec2(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.);gl_Position=vec4(ndc,1.,1.);}`;
const skyFragment=common+`
in vec2 ndc;
uniform float level,tanHalf,aspect;
uniform vec3 zenith,belt,forward,side;
uniform vec4 bands;
out vec4 color;
void main(){
  // The ray through this pixel (the view has no roll).
  vec3 up=cross(side,forward),ray=normalize(forward+side*ndc.x*tanHalf*aspect+up*ndc.y*tanHalf);
  if(ray.y<0.){
    // Below the horizon: a sea of mist reaching the skyline.
    vec2 p=eye.xz+ray.xz*(eye.y-${MIST.toFixed(3)})/-ray.y;
    float d=distance(p,eye.xz);
    vec3 c=mix(mist(p),far,1.-exp(-d*.42));
    color=vec4(expose(c)+grain(gl_FragCoord.xy),1.);return;
  }
  float h=asin(clamp(ray.y,0.,1.));
  // Opposite a rising sun: the Earth's own shadow low down, the pink Belt of Venus above it, then blue.
  vec3 c=mix(far,belt,smoothstep(bands.x,bands.y,h));
  c=mix(c,zenith,smoothstep(bands.y*.8,bands.z,h));
  c+=sunColor*bands.w*smoothstep(-.35,1.,ndc.x)*smoothstep(0.,.05,h)*exp(-h*7.);
  float star=0.;
  if(sunTan<0.){vec2 g=vec2(atan(ray.x,-ray.z),h)*95.,q=floor(g);float s=hash(q);
    if(s>.985)star=smoothstep(.16,.0,length(fract(g)-.5-(vec2(hash(q+7.),hash(q+3.))-.5)*.6))*(s-.985)*66.;}
  c+=star*clamp(-sunTan*9.,0.,1.)*smoothstep(.2,.5,h);
  color=vec4(expose(c)+grain(gl_FragCoord.xy),1.);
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
  vec2 dir=(v.xy*p.w-p.xy*v.w)*size,norm=vec2(-dir.y,dir.x)/max(length(dir),.000001);
  p.xy+=norm*route.y*width*2./size*p.w;gl_Position=p;along=route;
}`;
const routeFragment=`
precision highp float;
in vec2 along;
uniform float progress;
uniform vec4 paint;
out vec4 color;
void main(){if(along.x>progress)discard;color=vec4(paint.rgb,paint.a*(1.-smoothstep(.45,1.,abs(along.y))));}`;

// Colours through the morning, by sun elevation. Linear steps between these keep every in-between plausible.
const KEYS=[
  {at:-6,zenith:[.055,.082,.205],belt:[.17,.19,.37],far:[.16,.20,.36],mist:[.15,.18,.32],ambient:[.17,.21,.40],sun:[.9,.32,.3],glow:.02},
  {at:-2,zenith:[.085,.145,.32],belt:[.56,.38,.50],far:[.29,.33,.51],mist:[.27,.30,.47],ambient:[.28,.32,.52],sun:[1,.36,.28],glow:.10},
  {at:1.5,zenith:[.12,.235,.45],belt:[.80,.48,.53],far:[.50,.49,.63],mist:[.50,.47,.60],ambient:[.36,.40,.58],sun:[1.35,.52,.34],glow:.16},
  {at:6,zenith:[.12,.28,.53],belt:[.64,.58,.68],far:[.62,.65,.75],mist:[.80,.71,.71],ambient:[.40,.47,.62],sun:[1.4,.86,.52],glow:.14},
  {at:15,zenith:[.10,.29,.56],belt:[.27,.49,.72],far:[.60,.73,.83],mist:[.90,.92,.94],ambient:[.44,.53,.66],sun:[1.32,1.10,.84],glow:.06},
];
function palette(elevation){
  let i=0;while(i<KEYS.length-2&&KEYS[i+1].at<elevation)i++;
  const a=KEYS[i],b=KEYS[i+1],t=clamp01((elevation-a.at)/(b.at-a.at));
  return Object.fromEntries(Object.keys(a).map(k=>[k,Array.isArray(a[k])?a[k].map((v,j)=>mix(v,b[k][j],t)):mix(a[k],b[k],t)]));
}

/** The scene's mesh: the elevation grid, lowered under the mist toward its edges, with the sun horizon of every point. */
function build(tile){
  const n=Math.round(Math.sqrt(tile.surfaceCount/6))+1,heights=new Float32Array(n*n),step=2/(n-1);
  for(let j=0;j<n;j++)for(let i=0;i<n;i++){
    const x=i*step-1,z=j*step-1,rim=Math.max(Math.abs(x),Math.abs(z),Math.hypot(x,z)*.86);
    heights[j*n+i]=mix(tile.vertices[(j*n+i)*8+1],MIST-.09,smooth((rim-.52)/.48));
  }
  const at=(x,z)=>{
    const u=(x+1)/step,v=(z+1)/step;if(u<0||v<0||u>=n-1||v>=n-1)return -1;
    const i=u|0,j=v|0,f=u-i,g=v-j,a=j*n+i;
    return (1-g)*(heights[a]*(1-f)+heights[a+1]*f)+g*(heights[a+n]*(1-f)+heights[a+n+1]*f);
  };
  const data=new Float32Array(n*n*7);
  for(let j=0;j<n;j++)for(let i=0;i<n;i++){
    const a=j*n+i,x=i*step-1,z=j*step-1,h=heights[a];
    let horizon=-1;
    for(let d=step*1.5,s=step;;d+=s,s*=1.03){
      const y=at(x+TOWARD[0]*d,z+TOWARD[1]*d);if(y<0)break;
      horizon=Math.max(horizon,(y-h)/d);
    }
    const nx=heights[j*n+Math.max(0,i-1)]-heights[j*n+Math.min(n-1,i+1)],nz=heights[Math.max(0,j-1)*n+i]-heights[Math.min(n-1,j+1)*n+i];
    data.set([x,h,z,nx,2*step,nz,horizon],a*7);
  }
  return {data,at,indices:tile.indices.subarray(0,tile.surfaceCount)};
}

export async function prepareSunrise(section){
  const art=section.querySelector('.sunrise'),canvas=art.querySelector('.surface'),labels=art.querySelector('.labels');
  const gl=canvas.getContext('webgl2',{antialias:true,alpha:false,powerPreference:'low-power'});
  if(!gl)return null;
  const shared='eye sunColor ambient far mistColor sunTan sunUp drift';
  const land=program(gl,landVertex,landFragment,'matrix light metres '+shared);
  const sky=program(gl,skyVertex,skyFragment,'tanHalf aspect zenith belt forward side bands '+shared);
  const rib=program(gl,routeVertex,routeFragment,'matrix size width progress paint');
  const [[tile]]=await Promise.all([loadMountain('gorgonio'),finishPrograms(gl,[land,sky,rib])]);
  const scene=build(tile),trail=tile.trail,summit=trail.at(-1),start=trail[0];
  const vao=(stride,sizes,data)=>{
    const v=gl.createVertexArray();gl.bindVertexArray(v);
    gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());gl.bufferData(gl.ARRAY_BUFFER,data,gl.STATIC_DRAW);
    let offset=0;sizes.forEach((size,i)=>{gl.enableVertexAttribArray(i);gl.vertexAttribPointer(i,size,gl.FLOAT,false,stride*4,offset*4);offset+=size;});
    return v;
  };
  const surface=vao(7,[3,3,1],scene.data);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,gl.createBuffer());gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,scene.indices,gl.STATIC_DRAW);
  const ribbon=vao(8,[3,3,2],tile.strip),empty=gl.createVertexArray();
  const g=labels.getContext('2d');
  let W=0,H=0,ratio=0,visible=false,last=0,held=null,dead=false;
  function resize(){
    const w=art.clientWidth,h=art.clientHeight,d=pixelRatio(w,h);
    if(w===W&&h===H&&d===ratio)return false;
    W=w;H=h;ratio=d;
    for(const c of [canvas,labels]){c.width=Math.round(w*d);c.height=Math.round(h*d);}
    return true;
  }
  /** p: the opening animation, 0–1. The visitor's own sun position (degrees), once set, takes over the light. */
  function draw(p){
    if(dead||!W||!H)return;
    last=p;
    const elevation=held??mix(DAWN.from,DAWN.to-4,smooth(p*1.02));
    const look=palette(elevation),aspect=W/H,tall=clamp01((1.35-aspect)/.85),push=smooth(p);
    const eye=[mix(.0,.20,tall)+.05*push,mix(.66,.86,tall)-.03*push,mix(1.52,2.05,tall)-.10*push];
    const center=[mix(-.05,.24,tall),mix(.655,.715,tall),-.1],fov=mix(.60,.72,tall);
    const M=camera(eye,center,aspect,fov,.02);
    const fw=center.map((v,i)=>v-eye[i]),len=Math.hypot(...fw);fw.forEach((v,i)=>fw[i]=v/len);
    const flat=Math.hypot(fw[0],fw[2]),side=[-fw[2]/flat,0,fw[0]/flat];
    const tangent=Math.tan((elevation+.8)*RAD)*EXAGGERATION,up=smooth((elevation+1.6)/2.4);
    const lit=Math.max(tangent,.12),norm=Math.hypot(1,lit);
    const bind=s=>{
      gl.useProgram(s.p);gl.uniform3fv(s.eye,eye);gl.uniform3fv(s.sunColor,look.sun);gl.uniform3fv(s.ambient,look.ambient);
      gl.uniform3fv(s.far,look.far);gl.uniform3fv(s.mistColor,look.mist);
      gl.uniform1f(s.sunTan,tangent);gl.uniform1f(s.sunUp,up);gl.uniform1f(s.drift,p*.16);
    };
    gl.viewport(0,0,canvas.width,canvas.height);
    gl.disable(gl.DEPTH_TEST);gl.disable(gl.BLEND);gl.depthMask(false);
    bind(sky);gl.bindVertexArray(empty);
    gl.uniform1f(sky.tanHalf,Math.tan(fov/2));gl.uniform1f(sky.aspect,aspect);
    gl.uniform3fv(sky.zenith,look.zenith);gl.uniform3fv(sky.belt,look.belt);
    gl.uniform3fv(sky.forward,fw);gl.uniform3fv(sky.side,side);
    // The band sinks toward the horizon as the sun comes up.
    const sink=clamp01((elevation+6)/12);
    gl.uniform4f(sky.bands,0,mix(.13,.055,sink),mix(.34,.22,sink),look.glow);
    gl.drawArrays(gl.TRIANGLES,0,3);
    gl.depthMask(true);gl.clear(gl.DEPTH_BUFFER_BIT);gl.enable(gl.DEPTH_TEST);gl.depthFunc(gl.LEQUAL);
    bind(land);gl.uniformMatrix4fv(land.matrix,false,M);gl.uniform1f(land.metres,tile.metres);
    gl.uniform3f(land.light,TOWARD[0]/norm,lit/norm,TOWARD[1]/norm);
    gl.bindVertexArray(surface);gl.drawElements(gl.TRIANGLES,scene.indices.length,gl.UNSIGNED_SHORT,0);
    const t=smooth((p-.12)/.82),tip=pointAt(trail,t);
    if(t>0){
      gl.useProgram(rib.p);gl.bindVertexArray(ribbon);gl.uniformMatrix4fv(rib.matrix,false,M);
      gl.uniform2f(rib.size,W,H);gl.uniform1f(rib.progress,t);
      gl.enable(gl.BLEND);gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);gl.depthMask(false);
      const stroke=(width,...paint)=>{gl.uniform1f(rib.width,width);gl.uniform4f(rib.paint,...paint);gl.drawArrays(gl.TRIANGLE_STRIP,0,trail.length*2);};
      stroke(5.5,.07,.09,.2,.42);stroke(2.7,1,.84,.42,1);
      gl.depthMask(true);
    }
    const project=([x,y,z])=>{const w=M[3]*x+M[7]*y+M[11]*z+M[15];
      return [(1+(M[0]*x+M[4]*y+M[8]*z+M[12])/w)*W/2,(1-(M[1]*x+M[5]*y+M[9]*z+M[13])/w)*H/2];};
    g.setTransform(ratio,0,0,ratio,0,0);g.clearRect(0,0,W,H);
    const dot=([x,y],r,fill)=>{g.beginPath();g.arc(x,y,r,0,7);g.fillStyle=fill;g.fill();};
    const font=getComputedStyle(art).fontFamily;
    const label=(pos,name,height,alpha,dy=-18)=>{
      if(alpha<=.01)return;
      const [x,y]=project(pos);g.globalAlpha=alpha;g.textAlign='left';g.font='650 14px '+font;
      const a=g.measureText(name).width;g.font='450 14px '+font;const b=g.measureText(height).width,w=a+b+8;
      const left=Math.max(14,Math.min(W-w-14,x-w/2));
      g.shadowColor='rgba(16,24,58,.55)';g.shadowBlur=10;g.fillStyle='#fff';
      g.font='650 14px '+font;g.fillText(name,left,y+dy);g.font='450 14px '+font;g.fillText(height,left+a+8,y+dy);
      g.shadowBlur=0;g.globalAlpha=1;
    };
    // Points behind a nearer ridge are not marked.
    const seen=([x,y,z])=>{for(let k=.04;k<1;k+=.02)if(scene.at(x+(eye[0]-x)*k,z+(eye[2]-z)*k)>y+.004+(eye[1]-y)*k)return false;return true;};
    if(seen(start))dot(project(start),4,'#fff');
    if(t>0&&t<1&&seen(tip)){const at=project(tip);dot(at,10,'rgba(255,214,110,.3)');dot(at,4.5,'#fff');}
    label(start,'Vivian Creek trailhead','6,300 ft',W>650&&seen(start)?1-smooth((t-.05)/.1):0,28);
    for(const [name,i] of tile.wp){
      const near=1-smooth((Math.abs(t-trail[i][4])-.04)/.07);
      if(t>=trail[i][4]&&seen(trail[i]))dot(project(trail[i]),3,'#fff');
      label(trail[i],name,(Math.round(trail[i][3]*.328084)*10).toLocaleString('en-US')+' ft',W>650?near:0);
    }
    if(t>.97){dot(project(summit),5,'#fff');label(summit,'San Gorgonio','11,503 ft',smooth((t-.97)/.03));}
    section.dispatchEvent(new CustomEvent('sun',{detail:elevation}));
    art.classList.add('rendered');
  }
  new ResizeObserver(()=>{if(visible&&resize())draw(last);}).observe(art);
  canvas.addEventListener('webglcontextlost',()=>{dead=true;art.classList.remove('rendered');});
  let queued=0;
  return {draw,show(value){visible=value;if(value)resize();},
    /** Hold the sun at an elevation (the slider), or null to give it back to the animation. */
    hold(value){held=value;if(value!==null&&!queued)queued=requestAnimationFrame(()=>{queued=0;draw(last);});}};
}
