// Dated satellite imagery for the map's Recent and Hike Season views: Sentinel-2 L2A (10 m, natural colour, ESA's
// Copernicus programme, free and open) from Microsoft's Planetary Computer, the same keyless service as the NAIP aerials.
// A tile is a mosaic of the scenes in its window (public/season-window.js) with at most 25% cloud: Hike Season puts the
// clearest scene first across three years; Recent the newest. Tiles are cached here by window, like the aerials.
import {Imagery} from './imagery.mjs';
import {GB} from './tilecache.mjs';
import {parseWindow} from '../public/season-window.js';
const PC='https://planetarycomputer.microsoft.com/api/data/v1';
export const MAX_CLOUD=25,SEASON_MIN=8,SEASON_MAX=14;
const today=now=>new Date(now()).toISOString().slice(0,10);

/** The mosaic search for a window key; throws (400) for anything that is not a window valid today. */
export function seasonSearch(key,now=Date.now){
  const w=parseWindow(key,today(now));if(!w)throw Object.assign(Error('Unknown imagery window.'),{status:400});
  const during=([from,to])=>({op:'anyinteracts',args:[{property:'datetime'},{interval:[from+'T00:00:00Z',to+'T23:59:59Z']}]});
  return {collections:['sentinel-2-l2a'],'filter-lang':'cql2-json',
    filter:{op:'and',args:[{op:'=',args:[{property:'collection'},'sentinel-2-l2a']},{op:'<=',args:[{property:'eo:cloud_cover'},MAX_CLOUD]},
      w.ranges.length>1?{op:'or',args:w.ranges.map(during)}:during(w.ranges[0])]},
    sortby:[w.kind==='season'?{field:'eo:cloud_cover',direction:'asc'}:{field:'datetime',direction:'desc'}]};
}
// Drawn from the red, green and blue surface-reflectance bands rather than the scenes' ready-made, heavily compressed
// colour image, which blows out granite and snow: reflectance 0–0.4 (bands carry a +1000 offset), gentle gamma and colour.
export const SEASON_STYLE='raw1';
const BANDS='assets=B04&assets=B03&assets=B02&nodata=0&rescale=1000%2C5000&color_formula='+encodeURIComponent('Gamma RGB 1.4 Saturation 1.3');
export const seasonTileURL=(id,z,x,y)=>`${PC}/mosaic/${id}/tiles/WebMercatorQuad/${z}/${x}/${y}@1x?collection=sentinel-2-l2a&${BANDS}&format=webp`;

export function seasonImagery(db,{now=Date.now,...options}={}){
  return new Imagery(db,{budget:4*GB,...options,table:'season_tiles',
    layer:{search:key=>seasonSearch(key,now),url:seasonTileURL,style:SEASON_STYLE,min:SEASON_MIN,max:SEASON_MAX,name:'Seasonal imagery'}});
}
