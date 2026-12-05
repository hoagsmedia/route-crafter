// MapLibre drapes style lines into cached terrain tiles. A pixel baked into an old tile can cover
// many screen pixels during a zoom. Project the ground centreline first, then expand it in CSS pixels.
// The 3D depth buffer still decides what is behind ridges and bridges: for what you are looking at, those stretches are
// drawn at full strength (GHOST) anyway, so a route reads as one unbroken line over the hills in front of it. A group
// may ask for less (a recorded hike: faint where the ground hides it).
const GHOST=1;
// Background routes and past hikes stay hidden behind terrain; the rest (deck: the open route on bridge decks) ghost through it.
// Per-instance attributes; `point` rebases them so a draw can start at any instance (WebGL2 has no base instance).
const ATTRS=[[0,3],[1,3],[2,4],[3,4],[5,2]];
function point(gl,first){let offset=first*64;for(const [i,size] of ATTRS){gl.vertexAttribPointer(i,size,gl.FLOAT,false,64,offset);offset+=size*4;}}
const GHOSTED=new Set(['viewed','route','deck','overlay','bend','trace']);
const vertex=`#version 300 es
layout(location=0) in vec3 a;
layout(location=1) in vec3 b;
layout(location=2) in vec4 rgba;
layout(location=3) in vec4 pen; // radius, distance along path, dash, gap
layout(location=4) in vec2 corner;
layout(location=5) in vec2 depthSlope;
uniform vec2 viewport;
out vec2 local;
flat out float lengthPx;
flat out vec4 color, style;
void main(){
  vec2 delta=(b.xy-a.xy)*viewport*.5;
  lengthPx=max(length(delta),.0001);
  vec2 tangent=delta/lengthPx, normal=vec2(-tangent.y,tangent.x);
  float end=corner.x, side=corner.y, r=pen.x+1.;
  local=vec2(mix(-r,lengthPx+r,end),side*r);
  vec3 p=mix(a,b,end);
  vec2 expand=(tangent*(2.*end-1.)+normal*side)*r*2./viewport;
  p.xy+=expand;
  p.z+=clamp(dot(depthSlope,expand),-.02,.02);
  gl_Position=vec4(p,1.);
  color=rgba; style=pen;
}`;
const fragment=`#version 300 es
precision highp float;
in vec2 local;
flat in float lengthPx;
flat in vec4 color, style;
uniform float opacity;
out vec4 pixel;
void main(){
  float x=clamp(local.x,0.,lengthPx), dx=abs(local.x-x);
  if(style.w>0.){
    float phase=mod(style.y+x,style.z+style.w);
    dx+=max(0.,min(phase-style.z,style.z+style.w-phase));
  }
  float edge=length(vec2(dx,local.y))-style.x;
  float alpha=color.a*opacity*(1.-smoothstep(-.5,.5,edge));
  pixel=vec4(color.rgb*alpha,alpha);
}`;

function programFor(gl){
  const program=gl.createProgram();
  for(const [type,source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]){
    const shader=gl.createShader(type);gl.shaderSource(shader,source);gl.compileShader(shader);
    gl.attachShader(program,shader);gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(program));
  return program;
}

export function terrainStrokes(map,Mercator){
  const groups=new Map(),ghosts=new Map(),canvas=map.getCanvas();
  let program,vao,buffer,quad,viewport,opacity,count=0,lastFrame='',ghostRanges=[];
  // Faded out (while the terrain rises) nothing is projected or drawn: the lines come back, placed once, when it ends.
  let fadeFrom=1,fadeTo=1,fadeAt=0;const FADE=150,shown=()=>fadeFrom+(fadeTo-fadeFrom)*Math.min(1,(performance.now()-fadeAt)/FADE);
  const invalidate=e=>{if(e.sourceId==='terrain')lastFrame='';};
  // Clip and subdivide long legs before projecting. A straight leg follows the latest DEM even
  // when its only two stored points are kilometres apart and just a small part is on screen.
  function vertices(matrix,w,h){
    const out=[],center=map.getCenter(),zoom=map.getZoom(),world=512*2**zoom;
    const scale=.85+.15*Math.max(0,Math.min(1,(zoom-9)/7));
    const meter=Mercator.fromLngLat(center).meterInMercatorCoordinateUnits();
    // Test the camera frustum through the full range of terrain elevations. A flat-map bounding
    // box can exclude a foreground ridge, especially when the camera looks nearly horizontally.
    const planes=[0,1,2].flatMap(axis=>[-1,1].map(sign=>{
      const margin=[1+32/w,1+32/h,1][axis],plane=i=>matrix[i+3]*margin+sign*matrix[i+axis];
      return [plane(0),plane(4),plane(12)+plane(8)*meter*(plane(8)>0?10000:-12000)];
    }));
    const visible=(west,north,east,south)=>planes.every(([x,y,c])=>x*(x<0?west:east)+y*(y<0?north:south)+c>=0);
    const project=(x,y,elevation)=>{
      const ll=new Mercator(x,y,0).toLngLat(),z=(elevation??map.queryTerrainElevation(ll.wrap())??0)*meter;
      const clip=i=>matrix[i]*x+matrix[i+4]*y+matrix[i+8]*z+matrix[i+12],depth=clip(3);
      if(depth<=0||clip(2)<-depth)return null;
      // A small depth bias keeps the screen-wide stroke on the visible face of a slope.
      return [clip(0)/depth,clip(1)/depth,clip(2)/depth-.0002];
    };
    ghostRanges=[];
    for(const key of ['history','saved','viewed','select','route','deck','overlay','bend','trace']){const from=out.length/16;for(const path of groups.get(key)||[]){
      const {points,rgba,width,dash}=path,r=width*scale/2;
      const wrap=Math.round((center.lng+180)/360-points[0].x);
      if(!visible(path.minX+wrap,path.minY,path.maxX+wrap,path.maxY))continue;
      let along=0,previous=null;
      const segment=(ax,ay,bx,by)=>{
        if(!visible(Math.min(ax,bx),Math.min(ay,by),Math.max(ax,bx),Math.max(ay,by))){previous=null;return;}
        if(Math.max(Math.abs(ax-bx),Math.abs(ay-by))*world>16){
          const x=(ax+bx)/2,y=(ay+by)/2;segment(ax,ay,x,y);segment(x,y,bx,by);return;
        }
        const a=previous||project(ax,ay,path.elevation),b=previous=project(bx,by,path.elevation);
        if(!a||!b)return;
        const length=Math.hypot((b[0]-a[0])*w/2,(b[1]-a[1])*h/2);if(length<.001)return;
        const phase=along;along+=length;
        if([0,1].some(i=>Math.min(a[i],b[i])>1.15||Math.max(a[i],b[i])< -1.15))return;
        // Depth must follow the surface across the width too, or a pitched slope clips off one side.
        const normal=2/(world*Math.hypot(bx-ax,by-ay));
        const side=project(ax-(by-ay)*normal,ay+(bx-ax)*normal,path.elevation)||a;
        const u=b.map((v,i)=>v-a[i]),v=side.map((n,i)=>n-a[i]),det=u[0]*v[1]-u[1]*v[0];
        const sx=det?(u[2]*v[1]-u[1]*v[2])/det:0,sy=det?(u[0]*v[2]-u[2]*v[0])/det:0;
        out.push(...a,...b,...rgba,r,phase,(dash[0]||0)*scale,(dash[1]||0)*scale,sx,sy);
      };
      for(let i=1;i<points.length;i++){const a=points[i-1],b=points[i];segment(a.x+wrap,a.y,b.x+wrap,b.y);}
    }
      // Only what you are looking at shows through hills: the selected or edited route, drawing, recording and overlays.
      const to=out.length/16,last=ghostRanges.at(-1),strength=ghosts.get(key)??GHOST;
      if(GHOSTED.has(key)&&to>from){if(last?.[1]===from&&last[2]===strength)last[1]=to;else ghostRanges.push([from,to,strength]);}
    }
    return new Float32Array(out);
  }
  return {id:'planner-strokes',type:'custom',renderingMode:'3d',
    /** Ground heights changed without the camera moving (the terrain finished rising): project again. */
    refresh(){lastFrame='';map.triggerRepaint();},
    /** Fades every stroke out (false) or back in (true) over about 150 ms. Fading out keeps the last projection. */
    fade(on){fadeFrom=shown();fadeTo=on?1:0;fadeAt=performance.now();if(on)lastFrame='';map.triggerRepaint();},
    /** `ghost`: how strongly the group shows where terrain hides it (GHOSTED groups only). */
    set(key,strokes,ghost=GHOST){
      ghosts.set(key,ghost);const paths=[];
      for(const {lines,color,width,opacity,dash,elevation} of strokes){
        const rgb=parseInt(color.slice(1),16),rgba=[(rgb>>16&255)/255,(rgb>>8&255)/255,(rgb&255)/255,opacity];
        for(const line of lines){if(line.length<2)continue;
          let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity,lastX;
          const points=line.map(ll=>{const p=Mercator.fromLngLat([ll[0],Math.max(-85.051129,Math.min(85.051129,ll[1]))]);
            if(lastX!==undefined)p.x+=Math.round(lastX-p.x);lastX=p.x;
            minX=Math.min(minX,p.x);maxX=Math.max(maxX,p.x);minY=Math.min(minY,p.y);maxY=Math.max(maxY,p.y);return p;});
          paths.push({points,elevation,minX,minY,maxX,maxY,rgba,width:Math.max(1,Math.min(16,width)),dash});
        }
      }
      groups.set(key,paths);lastFrame='';map.triggerRepaint();
    },
    onAdd(_,gl){
      program=programFor(gl);viewport=gl.getUniformLocation(program,'viewport');opacity=gl.getUniformLocation(program,'opacity');
      const previousVAO=gl.getParameter(gl.VERTEX_ARRAY_BINDING),previousBuffer=gl.getParameter(gl.ARRAY_BUFFER_BINDING);
      vao=gl.createVertexArray();buffer=gl.createBuffer();gl.bindVertexArray(vao);gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
      for(const [i] of ATTRS){gl.enableVertexAttribArray(i);gl.vertexAttribDivisor(i,1);}point(gl,0);
      quad=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,quad);
      gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([0,-1,0,1,1,-1,1,1]),gl.STATIC_DRAW);
      gl.enableVertexAttribArray(4);gl.vertexAttribPointer(4,2,gl.FLOAT,false,0,0);
      gl.bindVertexArray(previousVAO);gl.bindBuffer(gl.ARRAY_BUFFER,previousBuffer);map.on('sourcedata',invalidate);
    },
    render(gl,{defaultProjectionData:{mainMatrix}}){
      const w=canvas.clientWidth,h=canvas.clientHeight;if(!w||!h)return;
      const alpha=shown();if(alpha<=0)return;
      if(alpha!==fadeTo)map.triggerRepaint();
      const frame=w+','+h+','+mainMatrix.join(',');
      if(fadeTo&&frame!==lastFrame){const data=vertices(mainMatrix,w,h);count=data.length/16;lastFrame=frame;
        gl.bindBuffer(gl.ARRAY_BUFFER,buffer);gl.bufferData(gl.ARRAY_BUFFER,data,gl.DYNAMIC_DRAW);}
      if(!count)return;
      gl.useProgram(program);gl.uniform2f(viewport,w,h);gl.uniform1f(opacity,alpha);gl.bindVertexArray(vao);gl.depthMask(false);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,4,count);
      // Behind a ridge the route is not lost: a second pass draws only the hidden pixels (depth reversed) at each group's
      // ghost strength, so it shows through the terrain. The two passes never cover the same pixel.
      const depthFunc=gl.getParameter(gl.DEPTH_FUNC);
      if(ghostRanges.length){gl.depthFunc(gl.GREATER);gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
        for(const [from,to,strength] of ghostRanges){gl.uniform1f(opacity,alpha*strength);point(gl,from);gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,4,to-from);}
        point(gl,0);gl.depthFunc(depthFunc);}
      gl.bindVertexArray(null);
    },
    onRemove(_,gl){map.off('sourcedata',invalidate);gl.deleteBuffer(buffer);gl.deleteBuffer(quad);gl.deleteVertexArray(vao);gl.deleteProgram(program);}
  };
}
