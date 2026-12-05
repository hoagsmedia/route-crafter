import {recordedSegments,assumedLines} from './bridge.js';

export function gpxPoint(p){
  const lat=Number(p.getAttribute('lat')?.trim()||NaN),lng=Number(p.getAttribute('lon')?.trim()||NaN);
  if(!Number.isFinite(lat)||Math.abs(lat)>90||!Number.isFinite(lng)||Math.abs(lng)>180)throw Error('GPX point has invalid coordinates.');
  return {lat,lng};
}

export function parseInterchange(text,filename){
  if(!/\.(kml|gpx)$/i.test(filename))return JSON.parse(text);
  const doc=new DOMParser().parseFromString(text,'application/xml');if(doc.querySelector('parsererror'))throw Error('Invalid XML file.');
  const tags=(root,name)=>[...root.getElementsByTagNameNS('*',name)],first=(root,name)=>tags(root,name)[0]?.textContent||'',features=[];
  // The old fallback name stays in the import ID so unnamed files still deduplicate.
  const add=(name,notes,type,coordinates,fallback)=>features.push({type:'Feature',properties:{name,notes},geometry:{type,coordinates},importName:name||fallback});
  if(/\.gpx$/i.test(filename)){
    const coords=p=>coordinate(gpxPoint(p));
    for(const p of tags(doc,'wpt'))add(first(p,'name'),first(p,'desc'),'Point',coords(p),'Bookmark');
    for(const segment of tags(doc,'trkseg')){const points=tags(segment,'trkpt').map(coords);if(points.length>1)add(first(segment.parentNode,'name'),first(segment.parentNode,'desc'),'LineString',points,'Imported track');}
    for(const route of tags(doc,'rte')){const points=tags(route,'rtept').map(coords);if(points.length>1)add(first(route,'name'),first(route,'desc'),'LineString',points,'Imported route');}
  }else for(const placemark of tags(doc,'Placemark')){
    const name=first(placemark,'name'),notes=first(placemark,'description');
    for(const kind of ['Point','LineString','Polygon'])for(const geometry of tags(placemark,kind)){if(kind==='Polygon'&&tags(geometry,'innerBoundaryIs').length)throw Error('Polygon holes are not supported.');const coordinates=first(geometry,'coordinates').trim().split(/\s+/).filter(Boolean).map(s=>s.split(',').slice(0,2).map(Number));if(!coordinates.length)continue;add(name,notes,kind,kind==='Point'?coordinates[0]:kind==='Polygon'?[coordinates]:coordinates,'Imported feature');}
  }
  if(!features.length)throw Error('No supported geometry found.');return {type:'FeatureCollection',features};
}
const xml=s=>String(s||'').replace(/[<>&"']/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&apos;'}[c]));
// One feature per recorded segment keeps pauses intact when the export is imported again.
function exportParts(items){return items.filter(d=>d.points?.length).flatMap(d=>{
  if(!d.pauses?.length&&!d.assumed?.length)return [d];
  return [...recordedSegments(d).map(points=>({...d,points})),...assumedLines(d).map(points=>({...d,name:d.name+' (filled in, assumed: not recorded)',points}))];
});}
const coordinate=p=>[p.lng,p.lat,...(Number.isFinite(p.altitude)?[p.altitude]:[])];
function geometry(d){const coordinates=d.points.map(coordinate);
  if(d.type==='waypoint'||coordinates.length===1)return {type:'Point',coordinates:coordinates[0]};
  if(d.type==='area')return {type:'Polygon',coordinates:[[...coordinates,coordinates[0]]]};
  return {type:'LineString',coordinates};}
export function toGeoJSON(items){return {type:'FeatureCollection',features:exportParts(items).map(d=>({type:'Feature',properties:{name:d.name,notes:d.notes||'',folder:d.folder||'',color:d.color||'#274e3c',kind:d.type||d.source||'route'},geometry:geometry(d)}))};}
export function exportKML(items){return '<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document>'+exportParts(items).map(d=>{
  const {type,coordinates}=geometry(d),points=type==='Point'?[coordinates]:type==='Polygon'?coordinates[0]:coordinates;
  const coords=`<coordinates>${points.map(p=>p.join(',')).join(' ')}</coordinates>`;
  const shape=type==='Polygon'?`<outerBoundaryIs><LinearRing>${coords}</LinearRing></outerBoundaryIs>`:coords;
  return `<Placemark><name>${xml(d.name)}</name><description>${xml(d.notes)}</description><ExtendedData><Data name="folder"><value>${xml(d.folder)}</value></Data></ExtendedData><${type}>${shape}</${type}></Placemark>`;
}).join('')+'</Document></kml>';}
