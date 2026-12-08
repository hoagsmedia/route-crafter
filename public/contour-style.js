// maplibre-contour reads these intervals in display units. Both renderers use the same index elevations.
const feetBands={10:[500,2500],11:[400,2000],12:[200,1000],13:[100,500],14:[40,200],15:[20,100]};
const metreBands={10:[200,1000],11:[100,500],12:[100,500],13:[50,250],14:[20,100],15:[10,50]};
export const feetPerMetre=1/0.3048;
export const contourThresholds=feet=>feet?feetBands:metreBands;
// Canonical tile zoom selects both intervals, including for overzoomed terrain.
export function contourBandMetres(tileZoom,feet){
  const band=contourThresholds(feet)[Math.min(15,tileZoom)];
  if(!band)return null;
  const unitsPerMetre=feet?feetPerMetre:1;
  return {minor:band[0]/unitsPerMetre,index:band[1]/unitsPerMetre};
}
// Night mode applies the red filter to the light canvas.
export const contourColor=(base,dark)=>dark?'#7d6a52':base==='terrain'?'#6e5a44':'#b08a60';
