// Real sunlight over the 3D map: the light, sky and mountain shadows of a chosen moment. A MapLibre custom layer that
// sits above the draped map and under its labels, pins and route. The map is drawn first, unlit; this layer then takes
// that picture, works out where on the ground every pixel is, and lights it.
//
// Shadows are worked out from the elevation tiles, not guessed from the slope: from each point the ground is followed
// toward the sun, up to 200 km, to see whether a ridge stands in the way. Three grids share that work, each four times
// wider and coarser than the last, so a far range still shades the valley in front of you. They hold until the sun or
// the place changes, so moving the camera costs one screen-sized pass.
import {imageData,pixelHeight} from './dem.js';
const RAD=Math.PI/180,TILES=4,SIZE=256,GRID=TILES*SIZE,EARTH=40075.0167,STEP=2;
const clamp01=t=>Math.max(0,Math.min(1,t)),mix=(a,b,t)=>a+(b-a)*t,smooth=t=>{t=clamp01(t);return t*t*(3-2*t);};

// Colours through the day, by the sun's height in degrees. Linear steps between these keep every in-between plausible.
const KEYS=[
  {at:-6,zenith:[.055,.082,.205],belt:[.17,.19,.37],far:[.16,.20,.36],mist:[.15,.18,.32],ambient:[.17,.21,.40],sun:[.9,.32,.3],west:[.44,.27,.36],glow:.05},
  {at:-2,zenith:[.085,.145,.32],belt:[.56,.38,.50],far:[.29,.33,.51],mist:[.27,.30,.47],ambient:[.28,.32,.52],sun:[1,.36,.28],west:[.93,.50,.38],glow:.16},
  {at:1.5,zenith:[.12,.235,.45],belt:[.80,.48,.53],far:[.50,.49,.63],mist:[.50,.47,.60],ambient:[.36,.40,.58],sun:[1.35,.52,.34],west:[1,.68,.42],glow:.22},
  {at:6,zenith:[.12,.28,.53],belt:[.64,.58,.68],far:[.62,.65,.75],mist:[.80,.71,.71],ambient:[.40,.47,.62],sun:[1.4,.86,.52],west:[1,.84,.62],glow:.2},
  {at:15,zenith:[.10,.29,.56],belt:[.27,.49,.72],far:[.60,.73,.83],mist:[.90,.92,.94],ambient:[.44,.53,.66],sun:[1.32,1.10,.84],west:[.80,.86,.88],glow:.12},
  {at:40,zenith:[.13,.36,.66],belt:[.36,.59,.82],far:[.70,.80,.88],mist:[.92,.94,.96],ambient:[.41,.46,.53],sun:[.82,.77,.69],west:[.70,.82,.90],glow:.05},
];
/** The light for a sun height: linear between the two nearest keys. */
export function palette(elevation){
  let i=0;while(i<KEYS.length-2&&KEYS[i+1].at<elevation)i++;
  const a=KEYS[i],b=KEYS[i+1],t=clamp01((elevation-a.at)/(b.at-a.at));
  return Object.fromEntries(Object.keys(a).map(k=>[k,Array.isArray(a[k])?a[k].map((v,j)=>mix(v,b[k][j],t)):mix(a[k],b[k],t)]));
}
/** The three grids around a place at a map zoom, coarsest first: tile zoom and north-west tile of each. */
export function gridsFor(mx,my,zoom,fine=0){
  const top=Math.max(8,Math.min(15,Math.round(zoom)+fine)),out=[];
  for(let k=2;k>=0;k--){const z=Math.max(4,top-k*STEP),n=2**z;
    out.push({z,x:Math.round(mx*n)-TILES/2,y:Math.max(0,Math.min(n-TILES,Math.round(my*n)-TILES/2))});}
  return out;
}

const quad=`#version 300 es
out vec2 uv;
void main(){uv=vec2(gl_VertexID==1?2.:0.,gl_VertexID==2?2.:0.);gl_Position=vec4(uv*2.-1.,0.,1.);}`;
// Heights are kept as 32·a+b in half floats: exact to centimetres, and still smooth when the GPU blends neighbours.
const heights=`#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 uv;
uniform sampler2D h0,h1,h2;
uniform vec3 grid[3]; // place (km east, km south) → grid: offset, scale
float tall(vec2 t){return t.x*32.+t.y;}
bool within(vec2 g){return all(greaterThan(g,vec2(.001)))&&all(lessThan(g,vec2(.999)));}
`;
const shadeFragment=heights+`
uniform int level;
uniform vec2 toward;
uniform float sunTan,highest;
out vec4 result;
float ground(vec2 p){
  vec2 g=p*grid[2].z+grid[2].xy;if(level<=2&&within(g))return tall(textureLod(h2,g,0.).xy);
  g=p*grid[1].z+grid[1].xy;if(level<=1&&within(g))return tall(textureLod(h1,g,0.).xy);
  g=p*grid[0].z+grid[0].xy;if(within(g))return tall(textureLod(h0,g,0.).xy);
  return -1e5;
}
float own(vec2 g){return level==2?tall(textureLod(h2,g,0.).xy):level==1?tall(textureLod(h1,g,0.).xy):tall(textureLod(h0,g,0.).xy);}
void main(){
  vec3 at=grid[level];
  float texel=1./(at.z*${GRID}.),e=1./${GRID}.;
  float h=own(uv);vec2 p=(uv-at.xy)/at.z;
  vec2 slope=vec2(own(uv-vec2(e,0.))-own(uv+vec2(e,0.)),own(uv-vec2(0.,e))-own(uv+vec2(0.,e)))/(2.*texel*1000.);
  vec3 n=normalize(vec3(slope,1.));
  // How far the sun clears everything between here and it, as a slope.
  float clear=1.,d=texel*1.5,s=texel;
  for(int i=0;i<120;i++){
    float ray=h+d*1000.*sunTan+d*d*.0683; // the Earth curves away under a far ridge
    if(ray>highest||d>200.)break;
    float g=ground(p+toward*d);if(g<-9e4)break;
    clear=min(clear,(ray-g)/(d*1000.));
    if(clear<-.03)break;
    d+=s;s=max(texel,d*.06);
  }
  result=vec4(smoothstep(-.012,.026,clear),n.xy*.5+.5,1.);
}`;
const lightFragment=`#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 uv;
uniform sampler2D map,depth,l0,l1,l2;
uniform vec3 grid[3];
uniform mat4 inverse;
uniform vec3 eye,light,disc,sunColor,ambient,far,mistColor,zenith,belt,west;
uniform vec4 bands; // belt bottom, belt top, blue from, glow
uniform float sunTan,sunUp,drift,reach,haze,dip,mistTop,mistDeep,mistAmount,paper,dark;
uniform vec2 pixel;
out vec4 color;
float hash(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
float noise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
  return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),f.x),f.y);}
float fbm(vec2 p){float s=0.,a=.5;for(int i=0;i<5;i++){s+=a*noise(p);p=mat2(1.6,1.2,-1.2,1.6)*p;a*=.5;}return s;}
vec3 expose(vec3 c){return mix(c,.72+.28*(1.-exp(-(c-.72)/.28)),step(.72,c));}
float grain(vec2 p){return (fract(52.9829189*fract(dot(p,vec2(.06711056,.00583715))))-.5)/255.;}
vec3 mist(vec2 p){return mistColor*(.86+.3*fbm(p*vec2(2.2,3.6)+drift));}
float deep(vec2 at){return dot(texture(depth,at),vec4(1./16777216.,1./65536.,1./256.,1.));}
vec3 place(float z){vec4 p=inverse*vec4(uv*2.-1.,z,1.);return p.xyz/p.w;}
// The colour the distance fades into: the same for far ground, for the mist beyond it and for the foot of the sky.
vec3 edge(vec2 to){return mix(far,west,.8*smoothstep(-.25,.95,dot(to,normalize(light.xy+1e-6))));}
vec3 mistAt(vec2 p,vec2 to){return mix(mist(p),edge(to)*(.9+.2*fbm(p*3.)),.75*smoothstep(-.1,.8,dot(to,normalize(light.xy+1e-6))));}
vec3 sky(vec3 ray){
  vec2 flatRay=normalize(ray.xy+1e-6);float facing=dot(flatRay,normalize(light.xy+1e-6));
  // The map ends a little below the true horizon, more so from high up: the sky starts where the ground stops.
  float h=asin(clamp(ray.z,-1.,1.))+dip;
  float off=acos(clamp(dot(ray,disc),-1.,1.));
  vec3 halo=sunColor*sunUp*(.55*exp(-off*9.)+.5*exp(-off*42.));
  if(h<0.){
    // Below that, where no ground has loaded: a sea of mist reaching the skyline.
    vec2 p=(eye.xy+ray.xy*max(eye.z-mistTop,.05)/-ray.z)/reach;float d=length(p-eye.xy/reach);
    return mix(mix(edge(flatRay),mistAt(p,flatRay),mistAmount),edge(flatRay),max(1.-exp(-d*.42),smoothstep(-.06,0.,h)))+halo;
  }
  // Opposite a low sun: the Earth's own shadow low down, the pink Belt of Venus above it, then blue. Toward it: gold.
  float side=smoothstep(-.25,.95,facing);
  vec3 low=edge(flatRay),band=mix(belt,mix(belt,west,.75),side);
  vec3 c=mix(low,band,smoothstep(bands.x,bands.y,h));
  c=mix(c,zenith,smoothstep(bands.y*.8,bands.z*(1.+.35*side),h));
  c+=sunColor*bands.w*smoothstep(-.35,1.,facing)*smoothstep(0.,.05,h)*exp(-h*7.);
  c+=halo;
  c=mix(c,vec3(3.2,3.,2.5),sunUp*(1.-smoothstep(.0085,.0125,off)));
  if(sunTan<0.){vec2 g=vec2(atan(ray.x,-ray.y),h)*95.,q=floor(g);float s=hash(q);
    if(s>.985)c+=smoothstep(.16,.0,length(fract(g)-.5-(vec2(hash(q+7.),hash(q+3.))-.5)*.6))*(s-.985)*66.*clamp(-sunTan*9.,0.,1.)*smoothstep(.2,.5,h);}
  return c;
}
void main(){
  vec4 drawn=texture(map,uv);
  float z=deep(uv);
  if(z>=1.){vec2 t=1./vec2(textureSize(depth,0)); // the depth picture is coarser than the screen: a neighbour's at the skyline
    for(int i=-1;i<=1;i++)for(int j=-1;j<=1;j++)z=min(z,deep(uv+vec2(i,j)*t));}
  vec2 o=pixel*.5;
  float solid=(texture(map,uv+vec2(o.x,o.y)).a+texture(map,uv+vec2(-o.x,o.y)).a+texture(map,uv+vec2(o.x,-o.y)).a+texture(map,uv-o).a)*.25;
  if(z>=1.)solid=0.;
  vec3 c=vec3(0.);
  if(solid<1.)c=sky(normalize(place(.9999)-eye));
  if(solid>0.){
    vec3 at=place(z);
    vec2 g=at.xy*grid[0].z+grid[0].xy;
    vec3 lit=texture(l0,clamp(g,.001,.999)).xyz;
    for(int i=1;i<3;i++){
      g=at.xy*grid[i].z+grid[i].xy;vec2 rim=min(g,1.-g);float w=smoothstep(.004,.06,min(rim.x,rim.y));
      vec3 finer=i==1?texture(l1,g).xyz:texture(l2,g).xyz;lit=mix(lit,finer,w);
    }
    vec2 nxy=lit.yz*2.-1.;vec3 N=normalize(vec3(nxy,sqrt(max(.02,1.-dot(nxy,nxy)))));
    vec3 ground=drawn.a>.5?drawn.rgb/drawn.a:vec3(.5);
    // Paper maps are printed near white: brought down to the brightness of real ground, their own colours kept.
    ground=mix(ground*.96,pow(ground,vec3(1.45))*.66,paper);
    ground=mix(ground,pow(drawn.rgb,vec3(.6))*.85,dark);// the dark map's inks, lifted to be seen by daylight
    float facing=max(dot(N,light),0.),shone=lit.x*sunUp;
    vec3 fill=ambient*(.55+.45*N.z);
    vec3 s=ground*(fill+sunColor*shone*(.10+1.08*pow(facing,.9)));
    float d=distance(at,eye)/reach;
    vec2 to=normalize(at.xy-eye.xy+1e-6);
    s=mix(s,edge(to),(1.-exp(-max(d-1.1,0.)*.34))*.8*haze);
    // Low ground far off lies in the morning mist.
    float veil=smoothstep(1.7,4.5,d)*.8*mistAmount*haze;
    if(veil>.004){float wisps=fbm(at.xy/reach*5.+drift*2.);
    s=mix(s,mistAt(at.xy/reach,to),(1.-smoothstep(mistTop,mistTop+mistDeep,at.z-(wisps-.5)*mistDeep*.8))*veil);}
    c=mix(c,s,solid);
  }
  color=vec4(expose(c)+grain(gl_FragCoord.xy),1.);
}`;

function program(gl,fragment,names){
  const p=gl.createProgram();
  for(const [type,source] of [[gl.VERTEX_SHADER,quad],[gl.FRAGMENT_SHADER,fragment]]){
    const s=gl.createShader(type);gl.shaderSource(s,source);gl.compileShader(s);gl.attachShader(p,s);gl.deleteShader(s);}
  gl.linkProgram(p);if(!gl.getProgramParameter(p,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(p)||'Sunlight shader');
  return {p,...Object.fromEntries(names.split(' ').map(n=>[n,gl.getUniformLocation(p,n)]))};
}
/** The inverse of a column-major 4×4 matrix, in double precision. */
export function invert(m){
  const a=[];for(let r=0;r<4;r++)a.push([m[r],m[r+4],m[r+8],m[r+12],+(r===0),+(r===1),+(r===2),+(r===3)]);
  for(let c=0;c<4;c++){
    let best=c;for(let r=c+1;r<4;r++)if(Math.abs(a[r][c])>Math.abs(a[best][c]))best=r;
    [a[c],a[best]]=[a[best],a[c]];const d=a[c][c];if(!d)return null;
    for(let k=0;k<8;k++)a[c][k]/=d;
    for(let r=0;r<4;r++)if(r!==c){const f=a[r][c];if(f)for(let k=0;k<8;k++)a[r][k]-=f*a[c][k];}
  }
  const out=new Array(16);for(let r=0;r<4;r++)for(let c=0;c<4;c++)out[c*4+r]=a[r][c+4];return out;
}

/** The light layer for an open 3D map. `paper()`: whether the map under it is a printed-style map
 *  (not photos); `dark()`: whether it is drawn in its dark colours. */
export function sunlight(scene,{paper,dark=()=>false}){
  const mapSize=()=>Math.max(scene.getContainer().clientWidth,scene.getContainer().clientHeight);
  let gl=null,shade,light,frame,copy,copySize='',grids=[null,null,null],wanted='',stale=[true,true,true],turn=0,sun={elevation:-6,azimuth:120,morning:true},dead=false,span=[0,1000],failed=false;
  const texture=(filter,wrap=gl.CLAMP_TO_EDGE)=>{const t=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,t);
    for(const [k,v] of [[gl.TEXTURE_MIN_FILTER,filter],[gl.TEXTURE_MAG_FILTER,gl.LINEAR],[gl.TEXTURE_WRAP_S,wrap],[gl.TEXTURE_WRAP_T,wrap]])gl.texParameteri(gl.TEXTURE_2D,k,v);return t;};
  // ---- The elevation grids, read from the same tiles as the terrain (so they work offline where the map does) ----
  async function load(spec){
    const n=2**spec.z,packed=new Float32Array(GRID*GRID*2);let low=1e9,high=-1e9,got=0;const sample=[];
    await Promise.all(Array.from({length:TILES*TILES},async(_,i)=>{
      const tx=i%TILES,ty=i/TILES|0,y=spec.y+ty;if(y<0||y>=n)return;
      const data=await imageData(spec.z,((spec.x+tx)%n+n)%n,y).catch(()=>null);if(!data)return;got++;
      for(let py=0;py<SIZE;py++)for(let px=0;px<SIZE;px++){
        const h=pixelHeight(data,px,py)+500,k=((ty*SIZE+py)*GRID+tx*SIZE+px)*2,a=Math.floor(h/32);
        packed[k]=a;packed[k+1]=h-a*32;if(h<low)low=h;if(h>high)high=h;if(!(px&31)&&!(py&31))sample.push(h);
      }}));
    if(!got)throw Error('No elevation here.');
    sample.sort((a,b)=>a-b);
    return {...spec,packed,low,high,floor:sample[sample.length*.06|0],tops:sample[sample.length*.95|0]};
  }
  function refresh(){
    if(dead)return;
    const c=scene.getCenter(),mx=(c.lng+180)/360,my=(1-Math.asinh(Math.tan(c.lat*RAD))/Math.PI)/2;
    const specs=gridsFor(mx,my,scene.getZoom(),mapSize()<950?1:0),key=specs.map(s=>[s.z,s.x,s.y]).join(';');
    if(key===wanted)return;wanted=key;
    // Coarse first: the whole view is lit early, then sharpens.
    specs.forEach((spec,i)=>{const old=grids[i];if(old&&old.z===spec.z&&old.x===spec.x&&old.y===spec.y)return;
      load(spec).then(data=>{if(dead||wanted!==key)return;const t=grids[i]?.tex;grids[i]={...data,tex:t||null,out:grids[i]?.out||null,fresh:true};stale=[true,true,true];scene.triggerRepaint();},()=>{});});
  }
  // Uniforms for the grids seen from a map centre: place (km) → grid position.
  const layout=(cx,cy,K)=>grids.flatMap(g=>{if(!g)return [-9,-9,0];const size=TILES/2**g.z;let dx=cx-g.x/2**g.z;dx-=Math.round(dx-size/2);return [dx/size,(cy-g.y/2**g.z)/size,1/(K*size)];});
  function centre(){const c=scene.getCenter(),cy=(1-Math.asinh(Math.tan(c.lat*RAD))/Math.PI)/2;return {cx:(c.lng+180)/360,cy,K:EARTH*Math.cos(c.lat*RAD)};}
  const facing=()=>[Math.sin(sun.azimuth*RAD),-Math.cos(sun.azimuth*RAD)];
  const rise=()=>Math.tan(Math.min(80,sun.elevation+(sun.elevation<12?.8:0))*RAD);
  const units=(s,list)=>list.forEach(([name,tex],i)=>{gl.activeTexture(gl.TEXTURE0+i);gl.bindTexture(gl.TEXTURE_2D,tex);gl.uniform1i(s[name],i);});
  function upload(g){
    g.tex||=texture(gl.LINEAR);gl.bindTexture(gl.TEXTURE_2D,g.tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,false);gl.pixelStorei(gl.UNPACK_ALIGNMENT,4);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RG16F,GRID,GRID,0,gl.RG,gl.FLOAT,g.packed);
    if(!g.out){g.out=texture(gl.LINEAR_MIPMAP_LINEAR);gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,GRID,GRID,0,gl.RGBA,gl.UNSIGNED_BYTE,null);}
    g.packed=null;g.fresh=false;
  }
  // The nearest ground is relit every frame while the sun moves; the two wider grids take turns, a frame behind at most.
  function relight(){
    const all=grids.some(g=>g?.fresh);for(const g of grids)if(g?.fresh)upload(g);
    if(!grids[0])return;
    const {cx,cy,K}=centre(),highest=Math.max(...grids.filter(Boolean).map(g=>g.high));
    span=[grids[1]||grids[0]].map(g=>[g.floor-500,g.tops-500])[0];
    gl.bindVertexArray(frame.vao);gl.bindFramebuffer(gl.FRAMEBUFFER,frame.buffer);gl.viewport(0,0,GRID,GRID);
    gl.disable(gl.BLEND);gl.disable(gl.DEPTH_TEST);gl.disable(gl.STENCIL_TEST);gl.disable(gl.SCISSOR_TEST);gl.disable(gl.CULL_FACE);gl.colorMask(true,true,true,true);
    gl.useProgram(shade.p);gl.uniform3fv(shade.grid,layout(cx,cy,K));gl.uniform2fv(shade.toward,facing());gl.uniform1f(shade.sunTan,rise());gl.uniform1f(shade.highest,highest);
    units(shade,grids.map((g,i)=>['h'+i,(g||grids[0]).tex]));
    turn^=1;const now=grids.flatMap((g,i)=>g&&stale[i]&&(all||i===2||!grids[2]||i===turn||!stale[turn])?[i]:[]);
    for(const i of now){const g=grids[i];
      gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,g.out,0);gl.uniform1i(shade.level,i);gl.drawArrays(gl.TRIANGLES,0,3);stale[i]=false;}
    gl.bindFramebuffer(gl.FRAMEBUFFER,null);gl.activeTexture(gl.TEXTURE0);
    for(const i of now){gl.bindTexture(gl.TEXTURE_2D,grids[i].out);gl.generateMipmap(gl.TEXTURE_2D);}
    grids.forEach((g,i)=>{if(!g)stale[i]=false;});if(stale.includes(true))scene.triggerRepaint();
  }
  const layer={id:'sunlight',type:'custom',renderingMode:'3d',
    onAdd(map,context){gl=context;
      try{shade=program(gl,shadeFragment,'h0 h1 h2 grid level toward sunTan highest');
        light=program(gl,lightFragment,'map depth l0 l1 l2 grid inverse eye light disc sunColor ambient far mistColor zenith belt west bands sunTan sunUp drift reach haze dip mistTop mistDeep mistAmount paper dark pixel');
      }catch(e){failed=true;console.error('Sunlight:',e.message);return;}
      frame={vao:gl.createVertexArray(),buffer:gl.createFramebuffer()};stale=[true,true,true];for(const g of grids)if(g&&!g.packed)grids[grids.indexOf(g)]=null;wanted='';refresh();},
    onRemove(){if(!gl)return;for(const g of grids)if(g){if(g.tex)gl.deleteTexture(g.tex);if(g.out)gl.deleteTexture(g.out);}
      if(copy)gl.deleteTexture(copy);if(frame){gl.deleteFramebuffer(frame.buffer);gl.deleteVertexArray(frame.vao);}if(shade)gl.deleteProgram(shade.p);if(light)gl.deleteProgram(light.p);
      copy=null;copySize='';grids=[null,null,null];gl=null;},
    prerender(){if(!failed&&stale.includes(true))relight();},
    render(_,{defaultProjectionData:{mainMatrix},farZ}){
      const terrain=scene.terrain;if(failed||!terrain||!grids[0]?.out)return;
      const w=gl.drawingBufferWidth,h=gl.drawingBufferHeight;
      gl.activeTexture(gl.TEXTURE0);
      if(copySize!==w+','+h){if(copy)gl.deleteTexture(copy);copy=texture(gl.LINEAR);gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,w,h,0,gl.RGBA,gl.UNSIGNED_BYTE,null);copySize=w+','+h;}
      gl.bindTexture(gl.TEXTURE_2D,copy);gl.copyTexSubImage2D(gl.TEXTURE_2D,0,0,0,0,0,w,h);
      const depth=terrain._fboDepthTexture?.texture;if(!depth)return;
      // Everything in kilometres from the map centre, so 32-bit positions on the GPU stay exact.
      const {cx,cy,K}=centre(),m=[...mainMatrix];
      for(let r=0;r<4;r++)m[12+r]+=m[r]*cx+m[4+r]*cy;for(let i=0;i<12;i++)m[i]/=K;
      const inv=invert(m);if(!inv)return;
      const eye=[8,9,10].map(i=>inv[i]/inv[11]),ground=(scene.queryTerrainElevation(scene.getCenter())||0)/1000,reach=Math.max(.05,Math.hypot(eye[0],eye[1],eye[2]-ground))/1.6;
      // One over the distance (km) at which the map stops drawing ground.
      const edge=(scene.transform?.cameraToCenterDistance||0)/((farZ||1)*reach*1.6);
      const {elevation}=sun,look=palette(elevation),[ex,sy]=facing(),up=smooth((elevation+1.6)/2.4),high=Math.max(elevation,-1)*RAD;
      const lit=Math.max(elevation,4)*RAD,relief=Math.max(200,span[1]-span[0])/1000;
      gl.useProgram(light.p);gl.bindVertexArray(frame.vao);
      units(light,[['map',copy],['depth',depth],...grids.map((g,i)=>['l'+i,(g||grids[0]).out])]);
      gl.uniform3fv(light.grid,layout(cx,cy,K));gl.uniformMatrix4fv(light.inverse,false,inv);gl.uniform3fv(light.eye,eye);
      // The disc stands where the sun is; the slopes are lit from a few degrees up, or first light would only graze them.
      gl.uniform3f(light.disc,ex*Math.cos(high),sy*Math.cos(high),Math.sin(high));gl.uniform3f(light.light,ex*Math.cos(lit),sy*Math.cos(lit),Math.sin(lit));
      for(const [name,key] of [['sunColor','sun'],['ambient','ambient'],['far','far'],['mistColor','mist'],['zenith','zenith'],['belt','belt'],['west','west']])gl.uniform3fv(light[name],look[key]);
      const sink=clamp01((elevation+6)/12);
      gl.uniform4f(light.bands,0,mix(.13,.055,sink),mix(.34,.22,sink),look.glow);
      gl.uniform1f(light.sunTan,Math.tan(elevation*RAD));gl.uniform1f(light.sunUp,up);gl.uniform1f(light.drift,elevation*.012);
      gl.uniform1f(light.reach,reach);gl.uniform1f(light.dip,Math.asin(clamp01(Math.max(0,eye[2]-ground)*edge)*.98));gl.uniform1f(light.haze,smooth((scene.getPitch()-15)/40)*(1-.4*smooth((elevation-12)/20)));
      gl.uniform1f(light.mistTop,span[0]/1000);gl.uniform1f(light.mistDeep,relief*.22);gl.uniform1f(light.mistAmount,sun.morning?1-smooth((elevation-5)/12):.25*(1-smooth((elevation-2)/8)));
      gl.uniform1f(light.paper,paper()?1:0);gl.uniform1f(light.dark,dark()?1:0);gl.uniform2f(light.pixel,1/w,1/h);
      gl.disable(gl.BLEND);gl.disable(gl.DEPTH_TEST);gl.disable(gl.STENCIL_TEST);gl.disable(gl.CULL_FACE);gl.depthMask(false);
      gl.drawArrays(gl.TRIANGLES,0,3);gl.activeTexture(gl.TEXTURE0);
    }};
  const moved=()=>refresh();scene.on('moveend',moved);
  return {layer,
    /** {elevation, azimuth} in degrees and whether it is before noon. */
    set(next){sun=next;stale=[true,true,true];scene.triggerRepaint();},
    get ready(){return !!grids[0]?.out;},get failed(){return failed;},
    remove(){dead=true;scene.off('moveend',moved);try{if(scene.getLayer('sunlight'))scene.removeLayer('sunlight');}catch{}}};
}
