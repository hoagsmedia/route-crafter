import {walkedSegments} from '../public/geo.js';

// Preserve raw device heights. Only the walked parts of a terrain-sourced hike need model samples.
export async function fillHikeTerrain(hike, terrain) {
  if(hike.elevationSource==='barometer')return hike;
  hike.elevationSource='terrain';
  const missing=walkedSegments(hike.points,hike.pauses).flat().filter(p=>!Number.isFinite(p.terrainAltitude));
  for(let i=0;i<missing.length;i+=16){
    await Promise.all(missing.slice(i,i+16).map(async point=>{
      const {value}=await terrain.sample(point);
      if(!Number.isFinite(value))throw Error('Terrain height unavailable.');
      point.terrainAltitude=value;
    }));
  }
  return hike;
}
