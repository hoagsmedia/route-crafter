// MapLibre GL 6.18, Mercator. Draw the top triangles of its shared 128×128 terrain mesh into
// the same depth range, after the base terrain stack and before labels, buildings and route ink.
import {contourBandMetres} from './contour-style.js';

const ID='terrain-contours';
// While DEMs are loading the vector layer still owns the lines.
export const needsVectorFallback=(vectorSuppressed,drawnTiles)=>vectorSuppressed&&drawnTiles===0;

const vertex=`#version 300 es
precision highp float;
layout(location=0) in vec2 pos;
uniform mat4 projection;
uniform sampler2D dem; // match the precision of the terrain vertex sampler
uniform vec4 unpack;
uniform mat4 demTransform; // scale and translation into the covering (possibly parent) DEM
uniform float dim, exaggeration, origin, intervalMetres;
out highp float level;

float heightAt(ivec2 p) {
  vec4 metres=(texelFetch(dem,p,0)*255.0)*unpack;
  return metres.r+metres.g+metres.b-unpack.a;
}
void main() {
  // Match MapLibre 6.18's Mercator get_elevation, including the operation order at tile edges.
  vec2 coord=(demTransform*vec4(pos,0.0,1.0)).xy*dim+1.5;
  vec2 f=fract(coord);
  ivec2 c=ivec2(floor(coord));
  ivec2 hi=textureSize(dem,0)-1;
  float tl=heightAt(clamp(c,ivec2(0),hi));
  float tr=heightAt(clamp(c+ivec2(1,0),ivec2(0),hi));
  float bl=heightAt(clamp(c+ivec2(0,1),ivec2(0),hi));
  float br=heightAt(clamp(c+ivec2(1,1),ivec2(0),hi));
  float e=mix(mix(tl,tr,f.x),mix(bl,br,f.x),f.y);
  level=(e-origin)/intervalMetres;
  gl_Position=projection*vec4(pos,e*exaggeration,1.0);
  gl_Position.z-=5e-7*gl_Position.w;
}`;

const fragment=`#version 300 es
precision highp float;
in highp float level;
uniform vec3 ink;
uniform float pixelRatio, cameraToCenter, minorPerIndex;
out vec4 pixel;

float line(float phase,float gradient,float width) {
  // Distance to the nearest whole elevation, in framebuffer pixels.
  float d=abs(fract(phase+0.5)-0.5)/max(gradient,1e-7);
  float radius=0.5*width*pixelRatio;
  float coverage=clamp(min(radius,d+0.5)-max(-radius,d-0.5),0.0,1.0);
  // Fade over 4 to 2.5 CSS pixels of spacing. Index lines can survive five times as far.
  return coverage*(1.0-smoothstep(0.25,0.4,gradient*pixelRatio));
}
void main() {
  float g=length(vec2(dFdx(level),dFdy(level)));
  float alpha=max(0.4*line(level,g,0.8),0.75*line(level/minorPerIndex,g/minorPerIndex,1.1));
  // A flat lake or an unloaded tile exactly on an index elevation is not a contour.
  alpha*=smoothstep(0.00005,0.0001,g*pixelRatio);
  // gl_FragCoord.w is reciprocal clip w. Normalize so the fade tracks the camera on resize.
  alpha*=1.0-smoothstep(1.5,4.0,1.0/(gl_FragCoord.w*cameraToCenter));
  pixel=vec4(ink*alpha,alpha);
}`;

function contourProgram(gl){
  const program=gl.createProgram();
  if(!program)return null;
  for(const [type,source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]){
    const shader=gl.createShader(type);
    if(!shader){gl.deleteProgram(program);return null;}
    gl.shaderSource(shader,source);
    gl.compileShader(shader);
    gl.attachShader(program,shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if(gl.getProgramParameter(program,gl.LINK_STATUS))return program;
  gl.deleteProgram(program);
  return null;
}

function terrainMesh(ground,id){
  const mesh=ground.getTerrainMesh(id,false);
  // MapLibre's Pos3dArray stores x, y and the skirt flag as three signed shorts.
  if(!mesh?.vertexBuffer?.buffer||mesh.vertexBuffer.itemSize!==6||!mesh.indexBuffer?.buffer||
     !Number.isInteger(ground.meshSize)||ground.meshSize<1)throw Error('Unsupported terrain mesh');
  return mesh;
}

export function addTerrainContours(map,usesFeet){
  const gl=map.painter?.context?.gl,ground=map.terrain,styleLine=map.getLayer('contours');
  const tiles=map.painter?.renderToTexture?._renderableTiles;
  if(map.getLayer(ID)||typeof styleLine?.isHidden!=='function'||!gl?.createVertexArray||typeof ground?.getTerrainData!=='function'||
     !Array.isArray(tiles)||!tiles[0]?.tileID||typeof map.transform?.getFastPathSimpleProjectionMatrix!=='function'||
     (map.getProjection()?.type??'mercator')!=='mercator'||!(map.transform.cameraToCenterDistance>0)||
     ![gl.VERTEX_SHADER,gl.FRAGMENT_SHADER].every(stage=>(gl.getShaderPrecisionFormat(stage,gl.HIGH_FLOAT)?.precision??0)>=23))return;
  try{terrainMesh(ground,tiles[0].tileID);}catch{return;}

  const program=contourProgram(gl);
  if(!program)return;
  const vao=gl.createVertexArray();
  if(!vao){gl.deleteProgram(program);return;}
  const uniforms={};
  for(const name of ['projection','dem','unpack','demTransform','dim','exaggeration','origin','intervalMetres','minorPerIndex','ink','pixelRatio','cameraToCenter']){
    uniforms[name]=gl.getUniformLocation(program,name);
  }
  const rgb=parseInt(map.getPaintProperty('contours','line-color').slice(1),16);
  const opacity=map.getPaintProperty('contours','line-layer-opacity');
  const transition=map.getPaintProperty('contours','line-layer-opacity-transition');
  const canvas=map.getCanvas(),matrix=new Float32Array(16);
  let suppressed=false,stopped=false,released=false,removalTimer;

  function restorePaint(){
    if(suppressed&&map.getLayer('contours')&&map.getPaintProperty('contours','line-layer-opacity')===0){
      map.setPaintProperty('contours','line-layer-opacity',opacity);
      map.setPaintProperty('contours','line-layer-opacity-transition',transition);
    }
  }
  function release(){
    if(released)return;
    released=true;
    gl.deleteVertexArray(vao);
    gl.deleteProgram(program);
  }
  function remove(){
    stopped=true;
    clearTimeout(removalTimer);
    map.off('style.load',styleReloaded);
    if(map.getLayer(ID)===installedLayer)map.removeLayer(ID);
    release();
  }
  function fallback(){
    stopped=true;
    restorePaint();
    removalTimer=setTimeout(remove,0);
  }
  function styleReloaded(){
    // A worker/context restart serializes the zero opacity but drops custom layers.
    if(map.getLayer('contours')===styleLine)return;
    restorePaint();
    remove();
  }
  function draw(){
    const ground=map.terrain,tiles=map.painter.renderToTexture._renderableTiles;
    if(!Array.isArray(tiles))throw Error('Missing terrain tile cover');
    if(!tiles.length)return 0;
    const mesh=terrainMesh(ground,tiles[0].tileID);
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER,mesh.vertexBuffer.buffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0,2,gl.SHORT,false,mesh.vertexBuffer.itemSize,0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,mesh.indexBuffer.buffer);
    const triangleIndices=6*ground.meshSize*ground.meshSize; // omit the crack-hiding skirts
    gl.useProgram(program);
    gl.uniform3f(uniforms.ink,(rgb>>16)/255,((rgb>>8)&255)/255,(rgb&255)/255);
    gl.uniform1i(uniforms.dem,0);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1f(uniforms.exaggeration,ground.exaggeration);
    gl.uniform1f(uniforms.pixelRatio,gl.drawingBufferWidth/canvas.clientWidth);
    gl.uniform1f(uniforms.cameraToCenter,map.transform.cameraToCenterDistance);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.frontFace(gl.CCW);
    gl.depthMask(false);
    const feet=usesFeet();
    let drawn=0;
    for(const {tileID} of tiles){
      const band=contourBandMetres(tileID.canonical.z,feet);
      if(!band)continue;
      const data=ground.getTerrainData(tileID);
      if(!data.tile?.dem||!data.tile.demTexture?.texture)continue;
      const projection=map.transform.getFastPathSimpleProjectionMatrix(tileID);
      if(data.u_terrain_matrix?.length!==16||projection?.length!==16||data.u_terrain_unpack?.length!==4||
         !(data.u_terrain_dim>0)||!Number.isFinite(data.tile.dem.min))throw Error('Unsupported terrain data');
      gl.bindTexture(gl.TEXTURE_2D,data.tile.demTexture.texture);
      gl.uniform4fv(uniforms.unpack,data.u_terrain_unpack);
      gl.uniform1f(uniforms.dim,data.u_terrain_dim);
      gl.uniform1f(uniforms.intervalMetres,band.minor);
      gl.uniform1f(uniforms.minorPerIndex,band.index/band.minor);
      // Rebase at a whole index elevation before interpolation, even for a shared parent DEM.
      gl.uniform1f(uniforms.origin,Math.floor(data.tile.dem.min/band.index)*band.index);
      matrix.set(data.u_terrain_matrix);
      gl.uniformMatrix4fv(uniforms.demTransform,false,matrix);
      matrix.set(projection);
      gl.uniformMatrix4fv(uniforms.projection,false,matrix);
      gl.drawElements(gl.TRIANGLES,triangleIndices,gl.UNSIGNED_SHORT,0);
      drawn++;
    }
    return drawn;
  }
  const layer={id:ID,type:'custom',renderingMode:'3d',
    render(){
      if(stopped)return;
      try{
        if(styleLine.isHidden(map.getZoom())||!canvas.clientWidth)return;
        const drawn=draw();
        if(needsVectorFallback(suppressed,drawn))fallback();
        else if(drawn&&!suppressed){
          map.setPaintProperty('contours','line-layer-opacity-transition',{duration:0,delay:0});
          map.setPaintProperty('contours','line-layer-opacity',0);
          suppressed=true;
        }
      }catch{fallback();}
      finally{gl.bindVertexArray(null);}
    },
    onRemove(){
      stopped=true;
      restorePaint();
      release();
    }
  };
  const order=map.getLayersOrder();
  map.addLayer(layer,order[order.indexOf('contours')+1]);
  const installedLayer=map.getLayer(ID);
  if(!installedLayer){release();return;}
  map.on('style.load',styleReloaded);
  return remove;
}
