#!/usr/bin/env node
// Downloads the boundaries of every U.S. wilderness area (National Wilderness Preservation System, published by
// wilderness.net / the University of Montana as a public ArcGIS layer) into one GeoJSON file, simplified to about 30 m.
// The permit check (lib/wilderness.mjs) reads it on the server; no route ever goes to this service.
// Usage: node scripts/refresh-wilderness.mjs <output.geojson>   (the server's ridb directory: ridb/wilderness.geojson)
import {writeFileSync,renameSync} from 'node:fs';

const LAYER='https://services1.arcgis.com/ERdCHt0sNM6dENSD/arcgis/rest/services/Wilderness_Areas_in_the_United_States/FeatureServer/0/query';
const out=process.argv[2];if(!out)throw Error('Give the output file.');
const page=async offset=>{
  const q=new URLSearchParams({where:'1=1',outFields:'WID,NAME,Agency,STATE,URL',outSR:'4326',f:'geojson',maxAllowableOffset:'0.0003',geometryPrecision:'5',
    orderByFields:'OBJECTID_1',resultOffset:String(offset),resultRecordCount:'50'});
  for(let attempt=0;;attempt++){
    try{const r=await fetch(`${LAYER}?${q}`,{signal:AbortSignal.timeout(120000)});if(!r.ok)throw Error('HTTP '+r.status);return await r.json();}
    catch(e){if(attempt>=4)throw e;await new Promise(res=>setTimeout(res,2000*2**attempt));}}
};
const features=[];
for(let offset=0;;offset+=50){const j=await page(offset);const f=j.features||[];
  for(const x of f)if(x.geometry&&x.properties?.NAME)features.push({type:'Feature',properties:{id:String(x.properties.WID??''),name:x.properties.NAME,agency:x.properties.Agency||'',state:x.properties.STATE||'',url:x.properties.URL||''},geometry:x.geometry});
  if(f.length<50&&!j.properties?.exceededTransferLimit)break;
  await new Promise(res=>setTimeout(res,250));}
if(features.length<700)throw Error(`Only ${features.length} wilderness areas came back; keeping the previous file.`);
writeFileSync(out+'.new',JSON.stringify({type:'FeatureCollection',source:'wilderness.net (National Wilderness Preservation System)',builtAt:new Date().toISOString(),features}));
renameSync(out+'.new',out);
console.log(`${features.length} wilderness areas written to ${out}.`);
