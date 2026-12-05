// Points of interest drawn by the basemap (peaks, campsites, springs…): a tap on one opens the point menu at the
// feature itself, named, so it can be bookmarked with its name and a matching icon.
const ICONS={peak:'summit',volcano:'summit',saddle:'summit',camp_site:'camp',caravan_site:'camp',drinking_water:'water',
  water_point:'water',spring:'spring',waterfall:'waterfall',parking:'parking',viewpoint:'view',toilets:'toilet',
  picnic_site:'picnic',shelter:'shelter',alpine_hut:'shelter',wilderness_hut:'shelter',cave_entrance:'cave',
  ranger_station:'trailhead',trailhead:'trailhead',water:'lake',lake:'lake',bridge:'bridge',fire_pit:'fire',gate:'gate',
  guidepost:'signpost',information:'signpost'};
export const poiIcon=kind=>Object.hasOwn(ICONS,kind)?ICONS[kind]:'flag';

// Basemap heights are metres unless the source explicitly supplies a unit.
function metres(value){
  if(Number.isFinite(value))return value;
  const match=typeof value==='string'&&/^([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*(m|ft)?$/i.exec(value.trim());
  if(match){const z=Number(match[1]);if(Number.isFinite(z))return match[2]?.toLowerCase()==='ft'?z*.3048:z;}
}

export function poiFeature(f){
  const c=f?.geometry?.type==='Point'&&f.geometry.coordinates;
  const name=(typeof f?.properties?.name==='string'&&f.properties.name.trim())||(f?.source==='rctrails'&&f.properties?.kind==='parking'?'Parking':'');
  if(!name||!c||!Number.isFinite(c[0])||!Number.isFinite(c[1]))return null;
  const elevation=metres(f.properties.elevation)??metres(f.properties.ele),kind=typeof f.properties.kind==='string'?f.properties.kind:'';
  return {...(elevation!=null?{elevation}:{}),name:name.slice(0,120),kind,icon:poiIcon(kind),lat:c[1],lng:c[0]};
}

// The basemap POI or trail parking marker under a tap (a finger-sized box), or null.
export function poiAt(ml,x,y,r=12){
  const layers=(ml?.getStyle?.()?.layers||[]).filter(l=>(l.type==='symbol'&&l['source-layer']==='pois')||
    (l.source==='rctrails'&&(l.type==='circle'||(l.type==='symbol'&&l.layout?.['symbol-placement']!=='line')))).map(l=>l.id);
  if(!layers.length)return null;
  for(const f of ml.queryRenderedFeatures([[x-r,y-r],[x+r,y+r]],{layers})){const p=poiFeature(f);if(p)return p;}
  return null;
}
