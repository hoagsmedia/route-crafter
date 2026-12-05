import test from 'node:test';
import assert from 'node:assert/strict';
import {cameraDistance,groundVisible,pinDepth} from '../public/pin-depth.js';

test('scale stays normal at the focus at any altitude and preserves minimum tap size',()=>{
  assert.equal(cameraDistance(300,850,450),500);
  assert.equal(cameraDistance(300,450,850),500);
  for(const centre of [50,1000,5000]){
    for(const [factor,button,tag] of [[0,1,1],[1,1,1],[1.25,.8,.8],[2,.7,.5],[10,.7,.5]]){
      for(const interactive of [true,false]){
        assert.equal(pinDepth(factor*centre,centre,0,10000,60,interactive,true).scale,interactive?button:tag);
      }
    }
  }
});

test('skyline fade ramps in above 30° and follows the visible range',()=>{
  for(const range of [300,5000,20000]){
    for(const [fraction,opacity] of [[0,1],[.4,1],[.65,.675],[.9,.35],[1,.35]]){
      for(const [pitch,ramp] of [[0,0],[30,0],[45,.5],[60,1]]){
        const cues=pinDepth(1000,1000,range*fraction,range,pitch,true,true);
        assert.ok(Math.abs(cues.opacity-(1-(1-opacity)*ramp))<1e-8);
      }
    }
  }
  assert.equal(pinDepth(1000,1000,500,10000,60,true,false).opacity,0);
});

test('a missing hit leaves the pin visible, a clipped pin or foreground ridge hides it',()=>{
  const near=10,far=1000;
  for(const [depth,hit,visible] of [[500,null,true],[5,null,true],[1001,null,false],[-10,20,false],
    [500,470,false],[500,497,true],[500,500,true]]){
    assert.equal(groundVisible(depth,near,far,hit),visible);
  }
});

test('vendored markers throttle bounded rays, settle on idle and moveend, and keep focus and drag',async t=>{
  const {Evented,LngLat,Marker,Point}=await import('maplibre-gl');
  const {groundMarkers}=await import('../public/ground-markers.js');
  const frames=new Map();let next=0,rays=0,hit=850,covered=true,selected=false,rising=false,moving=false;
  class Element extends EventTarget{
    constructor(button=false){super();this.button=button;}
    style={};classList={add(){},remove(){},toggle(){},contains:()=>rising};
    matches(){return this.button;}
    append(child){this.child=child;}
    contains(el){return el===this||!!el&&el===this.child;}
    appendChild(){}remove(){}
  }
  globalThis.document={createElement:()=>new Element()};
  globalThis.requestAnimationFrame=fn=>{frames.set(++next,fn);return next;};
  globalThis.cancelAnimationFrame=id=>frames.delete(id);
  t.after(()=>{delete globalThis.document;delete globalThis.requestAnimationFrame;delete globalThis.cancelAnimationFrame;});
  const flush=time=>{assert.equal(frames.size,1);const [id,fn]=[...frames][0];frames.delete(id);fn(time);};
  const matrix=new Float64Array(16);matrix[3]=1;
  const tr={width:500,height:400,nearZ:10,farZ:1000,pixelsPerMeter:.1,worldSize:1000,pitch:60,cameraToCenterDistance:100,
    modelViewProjectionMatrix:matrix,worldCoordinateHelper:{worldFromLngLat:()=>({x:.85,y:0})},
    getCameraLngLat:()=>new LngLat(0,0),getCameraAltitude:()=>100,
    getCoveringTilesDetailsProvider:()=>({allowWorldCopies:()=>false}),
    locationToScreenPoint:()=>new Point(240,200),
    _projection:{getRaySegmentFromPixel:(_tip,z)=>{assert.equal(z,-1);return {near:[10,0,100]};},
      _raycastTerrain(near,end){assert.deepEqual(near,[10,0,100]);assert.deepEqual(end,[850,0,100]);
        rays++;return hit===null?null:{x:hit/1000,y:0,z:100};}}};
  const scene=Object.assign(new Evented(),{_camera:{transform:tr},_clickTolerance:3,terrain:{getCoverageIndex:()=>covered?tr:null},
    project:tr.locationToScreenPoint,queryTerrainElevation:()=>100,getCanvasContainer:()=>new Element(),
    isMoving:()=>moving,getContainer:()=>new Element()});
  const GroundMarker=groundMarkers(scene,Marker),face=new Element(true),tag=new Element();
  const a=new GroundMarker({element:face,active:()=>selected,draggable:true}).setLngLat([.075,0]).addTo(scene);
  const b=new GroundMarker({element:tag}).setLngLat([.075,0]).addTo(scene);
  const host=a.getElement(),position=host.style.transform;
  scene.fire('render');flush(0);
  assert.equal(rays,2);assert.equal(host.inert,false);assert.equal(face.style.transform,'scale(0.7)');
  assert.equal(tag.style.transform,'scale(0.5)');assert.match(position,/translate/);
  assert.ok(+face.style.opacity>.35&&+face.style.opacity<1);
  scene.fire('render');flush(1);assert.equal(rays,2);
  moving=true;hit=630;
  for(const time of [15,50,99]){scene.fire('move');scene.fire('render');flush(time);assert.equal(rays,2);}
  scene.fire('render');flush(100);assert.equal(rays,4);assert.equal(host.inert,true);
  covered=false;scene.fire('render');flush(101);assert.equal(rays,4);assert.equal(host.inert,false);
  covered=true;hit=null;moving=false;scene.fire('moveend');flush(102);assert.equal(rays,6);assert.equal(host.inert,false);
  rising=true;scene.fire('move');scene.fire('idle');flush(110);assert.equal(rays,6);
  rising=false;hit=630;scene.fire('idle');flush(111);assert.equal(rays,8);assert.equal(host.inert,true);
  selected=true;a.refreshDepth();flush(120);assert.equal(host.inert,false);assert.equal(face.style.transform,'scale(1)');
  document.activeElement=face;selected=false;scene.fire('idle');flush(130);assert.equal(host.inert,false);
  assert.equal(face.style.opacity,'1');assert.equal(rays,9);
  // MapLibre starts dragging when the event target is the scaled face inside the host.
  document.activeElement=null;
  scene.unproject=()=>new LngLat(.075,0);
  const down=new Point(240,200);
  a._addDragHandler({originalEvent:{target:face},preventDefault(){},point:down});
  a._onMove({point:down.add(new Point(10,0))});flush(140);assert.equal(a._isDragging,true);assert.equal(host.inert,false);
  a._onUp();flush(150);assert.equal(a._isDragging,false);assert.equal(host.inert,true);
  assert.equal(host.style.transform,position);
  a.remove();b.remove();scene.fire('render');assert.equal(frames.size,0);scene.fire('remove');
});
