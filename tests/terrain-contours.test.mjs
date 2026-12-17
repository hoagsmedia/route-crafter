import test from 'node:test';
import assert from 'node:assert/strict';
import {pixelHeight} from '../public/dem.js';
import {contourBandMetres,contourThresholds,contourColor} from '../public/contour-style.js';
import {addTerrainContours,needsVectorFallback} from '../public/terrain-contours.js';

test('surface contours and labelled vector tiles share all six zoom bands in both units',()=>{
  for(const [feet,expected] of [[true,[500,400,200,100,40,20]],[false,[200,100,100,50,20,10]]]){
    const factor=feet?(1/0.3048):1;
    assert.equal(contourBandMetres(9,feet),null);
    expected.forEach((minor,i)=>{
      assert.deepEqual(contourThresholds(feet)[10+i],[minor,minor*5]);
      assert.deepEqual(contourBandMetres(10+i,feet),{minor:minor/factor,index:minor*5/factor});
    });
    assert.deepEqual(contourBandMetres(18,feet),contourBandMetres(15,feet));
  }
});

test('Terrarium preserves fractional metres across sea level, peaks and a byte carry',()=>{
  for(const [rgb,metres] of [[[127,255,128],-.5],[[128,0,0],0],[[145,69,64],4421.25],[[128,255,255],255+255/256],[[129,0,0],256]]){
    assert.equal(pixelHeight(Uint8Array.of(...rgb,255),0,0),metres);
  }
});

test('both contour-bearing bases use their day ink under the night filter and a shared dark ink',()=>{
  for(const [base,day] of [['topo','#b08a60'],['terrain','#6e5a44']]){
    assert.equal(contourColor(base,false),day);
    assert.equal(contourColor(base,true),'#7d6a52');
  }
});

test('an empty frame needs fallback only after the vector lines have been suppressed',()=>{
  for(const suppressed of [false,true]){
    assert.equal(needsVectorFallback(suppressed,0),suppressed);
    assert.equal(needsVectorFallback(suppressed,1),false);
  }
});

function scene(){
  const paint={'line-color':'#7d6a52','line-opacity':.4,'line-layer-opacity':.8,
    'line-layer-opacity-transition':{duration:250}};
  const mesh={vertexBuffer:{buffer:{},itemSize:6},indexBuffer:{buffer:{}}};
  const transform=Float64Array.from({length:16},(_,i)=>i/16);
  const data={tile:{dem:{min:4421},demTexture:{texture:'parent'}},u_terrain_matrix:transform,
    u_terrain_dim:256,u_terrain_unpack:[256,1,1/256,32768]};
  const tiles=Array.from({length:30},(_,i)=>({tileID:{canonical:{z:i<24?15:12}}}));
  const state={hidden:false,data,lookups:[],draws:[],released:[],removals:0,uniforms:{}};
  const gl=new Proxy({drawingBufferWidth:600,createProgram:()=>'program',createVertexArray:()=>'vao',
    createShader:()=>({}),getShaderPrecisionFormat:()=>({precision:23}),getProgramParameter:()=>true,
    getUniformLocation:(_,name)=>name,uniform1f:(name,v)=>{state.uniforms[name]=v;},
    uniformMatrix4fv:(name,_,v)=>{state.uniforms[name]=Array.from(v);},
    bindTexture:(_,v)=>{state.texture=v;},
    drawElements:(_,indices)=>state.draws.push({...state.uniforms,indices,texture:state.texture}),
    deleteProgram:v=>state.released.push(v),deleteVertexArray:v=>state.released.push(v)
  },{get:(o,k)=>k in o?o[k]:()=>{}});
  const layers=new Map([['contours',{isHidden:()=>state.hidden}]]),listeners=new Map();
  const map={painter:{context:{gl},renderToTexture:{_renderableTiles:tiles}},
    terrain:{meshSize:128,exaggeration:0,getTerrainMesh:()=>mesh,
      getTerrainData:id=>{state.lookups.push(id);return state.data;}},
    getCanvas:()=>({clientWidth:300}),getProjection:()=>undefined,getZoom:()=>13.5,
    transform:{cameraToCenterDistance:450,getFastPathSimpleProjectionMatrix:()=>transform},
    getLayer:id=>layers.get(id),getLayersOrder:()=>['contours','contour-labels'],
    addLayer:(layer,before)=>{assert.equal(before,'contour-labels');layers.set(layer.id,layer);},
    removeLayer:id=>{const layer=layers.get(id);layers.delete(id);state.removals++;layer.onRemove();},
    getPaintProperty:(_,p)=>paint[p],setPaintProperty:(_,p,v)=>{paint[p]=v;},
    on:(name,fn)=>listeners.set(name,fn),off:(name,fn)=>{if(listeners.get(name)===fn)listeners.delete(name);}
  };
  return {map,gl,state,layers,listeners,paint,mesh,tiles,transform};
}

test('incompatible WebGL or private terrain fields leave the vector style intact',()=>{
  for(const breakSupport of [
    s=>{s.gl.createVertexArray=null;}, s=>{s.gl.getShaderPrecisionFormat=()=>({precision:10});},
    s=>{s.map.painter.renderToTexture={};}, s=>{s.layers.set('contours',{});},
    s=>{s.mesh.vertexBuffer.buffer=null;}, s=>{s.mesh.vertexBuffer.itemSize=0;},
    s=>{s.mesh.indexBuffer.buffer=null;}, s=>{s.map.terrain.getTerrainMesh=()=>{throw Error();};}
  ]){
    const s=scene();
    breakSupport(s);
    assert.equal(addTerrainContours(s.map,()=>false),undefined);
    assert.equal(s.paint['line-layer-opacity'],.8);
    assert.equal(s.layers.size,1);
  }
});

test('the full mixed-zoom cover uses current DEMs and tile-specific index origins each frame',()=>{
  const {map,state,layers,paint,tiles,transform}=scene();
  let feet=false;
  const remove=addTerrainContours(map,()=>feet);
  const layer=layers.get('terrain-contours'),loaded=state.data;
  state.data={};
  layer.render();
  assert.equal(paint['line-layer-opacity'],.8);
  state.data=loaded;
  layer.render();
  assert.equal(paint['line-layer-opacity'],0);
  assert.equal(paint['line-opacity'],.4);
  assert.deepEqual(state.lookups,tiles.concat(tiles).map(t=>t.tileID));
  assert.equal(state.draws.length,30);
  for(const [i,d] of state.draws.entries()){
    assert.equal(d.intervalMetres,i<24?10:100);
    assert.equal(d.origin,i<24?4400:4000);
    assert.equal(d.minorPerIndex,5);
    assert.equal(d.indices,128*128*6);
    assert.equal(d.pixelRatio,2);
    assert.equal(d.cameraToCenter,450);
    assert.deepEqual(d.demTransform,Array.from(transform));
  }
  state.hidden=true;
  layer.render();
  assert.equal(state.lookups.length,60);
  state.hidden=false;
  map.terrain.exaggeration=.5;
  state.data={...loaded,tile:{dem:{min:-30},demTexture:{texture:'child'}}};
  feet=true;
  layer.render();
  assert.equal(state.lookups.length,90);
  assert.equal(state.draws.length,60);
  const last=state.draws.at(-1);
  assert.equal(last.intervalMetres,200/(1/0.3048));
  assert.equal(last.origin,-1000/(1/0.3048));
  assert.equal(last.texture,'child');
  assert.equal(last.exaggeration,.5);
  remove();
  assert.equal(paint['line-layer-opacity'],.8);
  assert.deepEqual(paint['line-layer-opacity-transition'],{duration:250});
  assert.deepEqual(state.released,['vao','program']);
});

test('runtime failures and empty covers restore vector paint and remove the pass once',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const fail of [
    s=>{s.tiles.length=0;}, s=>{s.state.data={};}, s=>{s.map.painter.renderToTexture=null;},
    s=>{s.map.terrain.getTerrainData=()=>{throw Error('changed private API');};}
  ]){
    const s=scene(),remove=addTerrainContours(s.map,()=>false);
    const layer=s.layers.get('terrain-contours');
    layer.render();
    fail(s);
    layer.render();
    assert.equal(s.paint['line-layer-opacity'],.8);
    assert.deepEqual(s.paint['line-layer-opacity-transition'],{duration:250});
    assert.equal(s.state.removals,0);
    layer.render();
    t.mock.timers.tick(0);
    assert.equal(s.state.removals,1);
    assert.equal(s.state.draws.length,30);
    remove();
    assert.deepEqual(s.state.released,['vao','program']);
  }
});

test('a rebuilt style recovers the vector paint serialized during surface rendering',()=>{
  // Worker restart drops the layer. Real context loss also calls onRemove on the old style.
  for(const destroyOldStyle of [false,true]){
    const s=scene(),remove=addTerrainContours(s.map,()=>false);
    const layer=s.layers.get('terrain-contours');
    layer.render();
    const snapshot={...s.paint};
    assert.equal(snapshot['line-layer-opacity'],0);
    if(destroyOldStyle)layer.onRemove();
    s.layers.delete('terrain-contours');
    s.layers.set('contours',{isHidden:()=>false});
    Object.assign(s.paint,snapshot);
    s.listeners.get('style.load')();
    assert.equal(s.paint['line-layer-opacity'],.8);
    assert.deepEqual(s.paint['line-layer-opacity-transition'],{duration:250});
    remove();
    assert.deepEqual(s.state.released,['vao','program']);
    assert.equal(s.listeners.size,0);
  }
});
