// Distances are metres. Clip depths are measured along the camera's viewing axis.
const clamp=(value,min,max)=>Math.max(min,Math.min(max,value));
export const cameraDistance=(groundDistance,cameraAltitude,pinElevation)=>
  Math.hypot(groundDistance,cameraAltitude-pinElevation);

export function pinDepth(distance,centreDistance,groundDistance,range,pitch,interactive,visible){
  const scale=distance>0?clamp(centreDistance/distance,interactive ? .7 : .5,1):1;
  const fade=clamp((groundDistance/range-.4)/.5,0,1)*clamp((pitch-30)/30,0,1);
  return {scale,opacity:visible?1-.65*fade:0};
}

export function groundVisible(depth,near,far,surfaceDepth){
  // The same 1% tolerance along the terrain ray used by MapLibre 6.18 markers.
  return depth>0&&depth<=far&&(depth<=near||surfaceDepth==null||surfaceDepth-near>=(depth-near)*.99);
}
