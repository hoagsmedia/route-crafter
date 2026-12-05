import {cameraDistance,groundVisible,pinDepth} from './pin-depth.js';

// MapLibre 6.18 Mercator projects world-pixel x/y and elevation in metres.
function clipDepth(matrix,x,y,z){
  return matrix[3]*x+matrix[7]*y+matrix[11]*z+matrix[15];
}

export function groundMarkers(scene,Marker){
  const pins=new Set();
  let frame=0,finalPass=false;
  function schedule(){
    if(pins.size&&!frame)frame=requestAnimationFrame(update);
  }
  function settle(){finalPass=true;schedule();}
  function update(now){
    frame=0;
    if(scene.getContainer().classList.contains('ground-rising')){finalPass=true;return;}
    const tr=scene._camera.transform,terrain=scene.terrain;
    const camera=tr.getCameraLngLat(),altitude=tr.getCameraAltitude();
    const range=tr.farZ/tr.pixelsPerMeter,centreDistance=tr.cameraToCenterDistance/tr.pixelsPerMeter;
    const matrix=tr.modelViewProjectionMatrix,world=tr.worldSize;
    const coverage=terrain?.getCoverageIndex(),exaggeration=terrain?.exaggeration;
    const moving=scene.isMoving();
    for(const pin of pins){
      if(pin.active?.()||pin._isDragging||pin.getElement().contains(document.activeElement)){
        pin.ray=null;pin.paint(1,1);continue;
      }
      const tip=pin._pos;
      if(!tip||tip.x<0||tip.x>tr.width||tip.y<0||tip.y>tr.height){
        pin.ray=null;pin.paint(1,0);continue;
      }
      const at=pin.getLngLat(),coord=tr.worldCoordinateHelper.worldFromLngLat(at.lng,at.lat);
      const elevation=scene.queryTerrainElevation(at)??0,x=coord.x*world,y=coord.y*world;
      const depth=clipDepth(matrix,x,y,elevation);
      let visible=groundVisible(depth,tr.nearZ,tr.farZ,null);
      if(visible&&depth>tr.nearZ&&coverage){
        const ray=pin.ray;
        const changed=!ray||ray.matrix!==matrix||ray.coverage!==coverage||
          ray.exaggeration!==exaggeration||ray.tip!==tip||ray.depth!==depth;
        if(finalPass||(changed&&(!ray||!moving||now-ray.time>=100))){
          // MapLibre 6.18's Mercator ray accepts world-pixel x/y and altitude in metres.
          // End the segment at the marker so terrain behind it costs no samples.
          const projection=tr._projection;
          const {near}=projection.getRaySegmentFromPixel(tip,-1);
          const hit=projection._raycastTerrain(near,[x,y,elevation],terrain);
          const surface=hit&&clipDepth(matrix,hit.x*world,hit.y*world,hit.z);
          pin.ray={time:now,matrix,coverage,exaggeration,tip,depth,visible:groundVisible(depth,tr.nearZ,tr.farZ,surface)};
        }
        visible=pin.ray.visible;
      }else pin.ray=null;
      const groundDistance=camera.distanceTo(at),distance=cameraDistance(groundDistance,altitude,elevation);
      const cues=pinDepth(distance,centreDistance,groundDistance,range,tr.pitch,pin.interactive,visible);
      pin.paint(cues.scale,cues.opacity);
    }
    finalPass=false;
  }
  scene.on('render',schedule);
  scene.on('moveend',settle);
  scene.on('idle',settle);
  scene.once('remove',()=>{
    scene.off('render',schedule);scene.off('moveend',settle);scene.off('idle',settle);
    cancelAnimationFrame(frame);pins.clear();
  });

  return class GroundMarker extends Marker {
    constructor({element,active,...options}){
      const host=document.createElement('div');
      host.className='ground-pin';host.inert=true;
      element.classList.add('ground-pin-face');element.style.opacity='0';host.append(element);
      super({...options,element:host,anchor:'bottom',offset:[0,0],subpixelPositioning:true});
      this.inner=element;this.active=active;
      this.interactive=!!options.draggable||element.matches('button,a[href],input,[tabindex],[role="button"]');
      host.addEventListener('focusin',schedule);host.addEventListener('focusout',schedule);
      if(options.draggable)this.on('dragend',schedule);
    }
    addTo(map){super.addTo(map);pins.add(this);schedule();return this;}
    remove(){pins.delete(this);return super.remove();}
    // Marker._update calls this on moves and coordinate changes. Batch its terrain check
    // with the skyline check so each visible tip needs only one ray and one opacity writer.
    _updateOpacity(){schedule();}
    refreshDepth(){schedule();}
    paint(scale,opacity){
      const face=this.inner,host=this.getElement();
      const transform=`scale(${Number(scale.toFixed(4))})`,alpha=String(Number(opacity.toFixed(4)));
      if(face.style.transform!==transform)face.style.transform=transform;
      if(face.style.opacity!==alpha)face.style.opacity=alpha;
      if(host.inert!==(opacity===0))host.inert=opacity===0;
    }
  };
}
