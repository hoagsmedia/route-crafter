// How far a point is from a road a car can use, from the vector basemap's own tiles (cluster/basemap, Protomaps): which
// end of a searched trail is its trailhead (people start where they can park). Dirt tracks count too, but their
// distance only when no paved road is near (a paved road is the likelier start). Nothing leaves the server.
import {gunzipSync} from 'node:zlib';
import {VectorTile} from '@mapbox/vector-tile';
import {PbfReader} from 'pbf';

const Z=14,TRACK=100000;// added to a track's metres: any paved road nearby ranks first
const drivable=p=>['highway','major_road','minor_road'].includes(p.kind)||(p.kind==='path'&&p.kind_detail==='track');

/** Metres from a point to the nearest drivable road in its zoom-14 tile and the eight around it (about 2 km); Infinity if none. */
export async function roadDistance(fetchTile,{lat,lng},skip=''){
  const fold=v=>String(v||'').toLowerCase().replace(/\s+/g,' ').trim(),own=fold(skip);
  const n=2**Z,r=lat*Math.PI/180,fx=(lng+180)/360*n,fy=(1-Math.log(Math.tan(r)+1/Math.cos(r))/Math.PI)/2*n,x=Math.floor(fx),y=Math.floor(fy);
  const unit=40075016.7*Math.cos(r)/n;let best=Infinity;
  const jobs=[];for(let dx=-1;dx<=1;dx++)for(let dy=-1;dy<=1;dy++)jobs.push([x+dx,y+dy]);
  await Promise.all(jobs.map(async([tx,ty])=>{let res;try{res=await fetchTile(Z,tx,ty);}catch{return;}
    if(res?.status!==200||!res.body?.length)return;
    const buf=res.encoding==='gzip'||res.body[0]===0x1f?gunzipSync(res.body):res.body,layer=new VectorTile(new PbfReader(buf)).layers.roads;if(!layer)return;
    for(let i=0;i<layer.length;i++){const f=layer.feature(i);if(!drivable(f.properties)||(own&&fold(f.properties.name)===own))continue;const extra=f.properties.kind==='path'?TRACK:0,ext=layer.extent||4096;
      for(const line of f.loadGeometry())for(let j=0;j<line.length;j++){
        // Distance to each segment, not just its vertices: a long straight road has few.
        const a=line[j],b=line[j+1]||a,ax=(tx+a.x/ext-fx)*unit,ay=(ty+a.y/ext-fy)*unit,bx=(tx+b.x/ext-fx)*unit,by=(ty+b.y/ext-fy)*unit;
        const dx=bx-ax,dy=by-ay,len=dx*dx+dy*dy,t=len?Math.max(0,Math.min(1,-(ax*dx+ay*dy)/len)):0;
        const d=Math.hypot(ax+t*dx,ay+t*dy)+extra;if(d<best)best=d;}}}));
  return best;
}

/** The index (0 or 1) of the end nearer a drivable road other than the trail itself (`name`: a dirt road searched as a
 *  trail); 0 when neither has one nearby or they tie. */
export async function trailheadEnd(fetchTile,ends,name=''){
  if(ends?.length!==2)return 0;
  const [a,b]=await Promise.all(ends.map(e=>roadDistance(fetchTile,e,name).catch(()=>Infinity)));
  return b<a?1:0;
}
