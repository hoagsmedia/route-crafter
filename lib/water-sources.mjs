import {readFileSync,statSync} from 'node:fs';
import {visibleWater} from '../public/water.js';
import {distance} from '../public/geo.js';

const CELL=.15; // Walking-network tile size in degrees.
const smallBox=b=>b.north-b.south<=4*CELL+1e-10&&b.east-b.west<=4*CELL+1e-10;
const inside=(p,b)=>p.lat>=b.south&&p.lat<=b.north&&p.lng>=b.west&&p.lng<=b.east;
const OSM=Object.freeze(['osm']);
const springName=name=>(name||'').toLowerCase().replace(/\bsprings?\b/g,' ').replace(/[^\p{L}\p{N}]+/gu,' ').trim().replace(/^(?:unnamed|unknown|no name|natural)$/,'');

export function sourceOf(e){
  const t=e?.tags||{};
  if(e?.type!=='node'||!Number.isFinite(e.lat)||!Number.isFinite(e.lon))return null;
  const kind=t.natural==='spring'?'spring':['drinking_water','water_point'].includes(t.amenity)||t.man_made==='water_tap'?'tap':null;
  if(!kind)return null;
  const w={id:e.id,lat:e.lat,lng:e.lon,kind,sources:OSM};
  if(t.name)w.name=String(t.name).trim().slice(0,120);
  if(['yes','no'].includes(t.drinking_water))w.drinkable=t.drinking_water==='yes';
  if([t.seasonal,t.intermittent].some(value=>value&&value!=='no'))w.seasonal=true;
  if(t.pump&&t.pump!=='no')w.pump=true;
  if(t.pump==='manual')w.handPump=true;
  w.sure=kind==='tap'&&(t.amenity==='drinking_water'||w.drinkable===true)&&!w.seasonal
    &&!['no','conditional','treated','boil'].includes(t.drinking_water)
    &&!['private','no','customers'].includes(t.access)&&t.operational_status!=='broken'
    &&t.disused!=='yes'&&t.abandoned!=='yes'&&!Object.keys(t).some(key=>/^(disused|abandoned):/.test(key));
  return w;
}

// Sparse grid shared by the file reader and the much finer, short-lived merge index.
class PointGrid{
  constructor(size){this.size=size;this.cells=new Map();}
  add(w){
    const key=Math.floor(w.lng/this.size)+','+Math.floor(w.lat/this.size);
    if(!this.cells.has(key))this.cells.set(key,[]);
    this.cells.get(key).push(w);
  }
  *within(box){
    const col=Math.floor(box.west/this.size),row=Math.floor(box.south/this.size);
    const endCol=Math.floor(box.east/this.size),endRow=Math.floor(box.north/this.size);
    if((endCol-col+1)*(endRow-row+1)>this.cells.size*4){
      for(const cell of this.cells.values())for(const w of cell)if(inside(w,box))yield w;
      return;
    }
    for(let x=col;x<=endCol;x++)for(let y=row;y<=endRow;y++){
      for(const w of this.cells.get(x+','+y)||[])if(inside(w,box))yield w;
    }
  }
}

class WaterFile{
  constructor(file,kind,source){this.file=file;this.kind=kind;this.sources=Object.freeze([source]);this.grid=new PointGrid(CELL);}
  load(){
    this.loaded=true;
    let mtime;
    try{mtime=statSync(this.file).mtimeMs;}catch{
      if(this.mtime!==undefined){this.grid=new PointGrid(CELL);this.mtime=undefined;}
      return;
    }
    if(mtime!==this.mtime){
      this.mtime=mtime;
      try{
        const grid=new PointGrid(CELL);
        for(const f of JSON.parse(readFileSync(this.file,'utf8')).features){
          const [lng,lat]=f.geometry?.coordinates||[],p=f.properties;
          if(f.geometry?.type!=='Point'||!Number.isFinite(lat)||!Number.isFinite(lng)||p?.id==null)continue;
          const w={id:p.id,lat,lng,kind:this.kind,sources:this.sources};
          for(const key of ['name','seasonal','pump','drinkable','url'])if(p[key]!=null)w[key]=p[key];
          if(this.kind==='campground'&&p.pump)w.handPump=true;
          w.sure=false;grid.add(w);
        }
        this.grid=grid;
      }catch{/* Keep the last readable generation. */}
    }
  }
  within(box){
    if(!this.loaded)this.load();
    return [...this.grid.within(box)];
  }
}

export class RidbWater extends WaterFile{
  constructor(file){super(file,'campground','ridb');}
}
export class UsgsSprings extends WaterFile{
  constructor(file){super(file,'spring','usgs');}
}
const SOURCES=['ridb','osm','usgs','flow'];
export const pickSources=v=>{const list=String(v||'ridb').split(',').filter(s=>SOURCES.includes(s));return list.length?[...new Set(list)]:['ridb'];};

async function osmIn(networks,box,timeout){
  const {west,south,east,north}=box,rows=Math.min(4,Math.ceil((north-south)/CELL)),cols=Math.min(4,Math.ceil((east-west)/CELL));
  const found=new Map(),deadline=Date.now()+timeout;
  let partial=false;
  for(let r=0;r<rows;r++)for(let c=0;c<cols;c++){
    if(Date.now()>deadline){partial=true;break;}
    const s=south+(north-south)*r/rows,n=south+(north-south)*(r+1)/rows,w=west+(east-west)*c/cols,e=west+(east-west)*(c+1)/cols;
    try{
      const net=await networks.get([{lat:s,lng:w},{lat:n,lng:e}],{margin:0,local:true});
      for(const el of net.elements||[]){const point=sourceOf(el);if(point&&inside(point,box))found.set(point.id,point);}
    }catch{partial=true;}
  }
  return {sources:[...found.values()],partial,attribution:'© OpenStreetMap contributors (ODbL)'};
}

export async function waterIn(networks,box,{timeout=15000,zoom=Infinity,sources=['ridb'],ridb,springs,flow}={}){
  const {west,south,east,north}=box;
  if(![west,south,east,north].every(Number.isFinite)||west< -180||east>180||south< -90||north>90||east<=west||north<=south||east-west>3||north-south>3)throw Error('Zoom in to see water sources.');
  if((sources.includes('osm')||sources.includes('flow'))&&!smallBox(box))throw Error('Zoom in to see water sources.');
  const camps=sources.includes('ridb')&&ridb?ridb.within(box):[];
  const natural=sources.includes('usgs')&&springs?springs.within(box):[];
  const osmRequest=sources.includes('osm')?osmIn(networks,box,timeout):Promise.resolve({sources:[]});
  const [osm,gauges]=await Promise.all([osmRequest,sources.includes('flow')&&flow&&zoom>=12
    ?flow.within(box,{waitFor:sources.length>1?osmRequest:undefined}):{sources:[]}]);
  const points=[...merge([...camps,...natural,...osm.sources]),...gauges.sources];
  // partial is about water (springs, taps): a slow or missing flow reading is told by flowPending, not as unchecked areas.
  return {...osm,sources:points.filter(w=>visibleWater(w,zoom)),partial:!!osm.partial,flowPending:!!gauges.pending};
}

function radius(a,b){
  if(a.kind==='spring'&&b.kind==='spring'){
    const first=springName(a.name),second=springName(b.name);
    if(first&&second)return first===second?150:0;
    return 75;
  }
  if(a.kind==='tap'&&b.kind==='tap')return 30;
  if(a.kind==='campground'&&b.kind==='tap'||b.kind==='campground'&&a.kind==='tap')return (a.kind==='tap'?a:b).drinkable===false?0:50;
  return 0;
}

export function merge(list){
  const named=w=>w.kind==='spring'?!!springName(w.name):!!w.name;
  const priority=w=>Number(w.kind==='campground')*4+Number(named(w))*2+Number(w.kind==='tap');
  const out=[],grid=new PointGrid(.002);
  for(const w of [...list].sort((a,b)=>priority(b)-priority(a))){
    let same,best=Infinity;
    if(w.kind==='spring'||w.kind==='tap'){
      const dy=200/110500,dx=dy/Math.max(.00001,Math.cos(w.lat*Math.PI/180));
      for(const other of grid.within({west:w.lng-dx,east:w.lng+dx,south:w.lat-dy,north:w.lat+dy})){
        const limit=radius(w,other);
        if(!limit)continue;
        const d=distance([w,other]);
        if(d>limit)continue;
        if(same?.kind==='campground'&&other.kind!=='campground')continue;
        if(d<best||other.kind==='campground'&&same?.kind!=='campground'){same=other;best=d;}
      }
    }
    if(!same){
      const point={...w,sources:w.sources||[],sure:w.kind==='tap'&&w.sure===true};
      out.push(point);grid.add(point);continue;
    }
    if(!same.name&&w.name)same.name=w.name;
    if(w.drinkable===false||same.drinkable===undefined&&w.drinkable!==undefined)same.drinkable=w.drinkable;
    if(w.seasonal)same.seasonal=true;
    if(w.pump)same.pump=true;
    if(w.handPump)same.handPump=true;
    same.sources=[...new Set([...same.sources,...(w.sources||[])])];
    same.sure=same.sure&&w.sure===true;
  }
  return out;
}

function paddedBox(line,near){
  let west=Infinity,east=-Infinity,south=Infinity,north=-Infinity;
  for(const p of line){
    west=Math.min(west,p.lng);east=Math.max(east,p.lng);south=Math.min(south,p.lat);north=Math.max(north,p.lat);
  }
  const dy=near/110500,dx=dy/Math.max(.00001,Math.cos(Math.max(Math.abs(south),Math.abs(north))*Math.PI/180));
  return {west:Math.max(-180,west-dx),east:Math.min(180,east+dx),south:Math.max(-90,south-dy),north:Math.min(90,north+dy)};
}

/** One list entry per source. Each separate route pass contributes its nearest approach to visits. */
export async function waterAlong(networks,points,{near=150,sources=['ridb'],...options}={}){
  const line=points.filter(p=>Number.isFinite(p?.lat)&&Number.isFinite(p?.lng));
  if(line.length<2)return {sources:[]};
  const box=paddedBox(line,near);
  const allowed=smallBox(box)?sources:sources.filter(s=>s!=='osm'&&s!=='flow');
  if(!allowed.length)return {sources:[],tooLarge:true};
  const result=await waterIn(networks,box,{...options,timeout:20000,sources:allowed});
  const grid=new PointGrid(.02),matches=new Map(),cum=new Float64Array(line.length);
  for(const w of result.sources)grid.add(w);
  for(let i=1;i<line.length;i++)cum[i]=cum[i-1]+distance([line[i-1],line[i]]);
  // A distant source need not be projected onto every segment of a long route.
  for(let start=0;start<line.length-1;start+=48){
    const end=Math.min(start+48,line.length-1);
    for(const w of grid.within(paddedBox(line.slice(start,end+1),near))){
      const k=111195*Math.cos(w.lat*Math.PI/180);
      for(let i=start+1;i<=end;i++){
        const a=line[i-1],b=line[i],ax=(a.lng-w.lng)*k,ay=(a.lat-w.lat)*111195;
        const dx=(b.lng-a.lng)*k,dy=(b.lat-a.lat)*111195,len2=dx*dx+dy*dy;
        const t=len2?Math.max(0,Math.min(1,-(ax*dx+ay*dy)/len2)):0;
        const off=Math.hypot(ax+t*dx,ay+t*dy);
        if(off>near)continue;
        const along=cum[i-1]+t*(cum[i]-cum[i-1]);
        let match=matches.get(w);
        if(!match){match={visits:[],last:-1};matches.set(w,match);}
        if(match.last!==i-1||Math.hypot(ax,ay)>near)match.visits.push({along,off});
        else if(off<match.visits.at(-1).off)match.visits[match.visits.length-1]={along,off};
        match.last=i;
      }
    }
  }
  const out=[];
  for(const [w,{visits}] of matches){
    out.push({...w,along:Math.round(visits[0].along),off:Math.round(visits[0].off),visits:visits.map(v=>Math.round(v.along))});
  }
  return {...result,sources:out.sort((a,b)=>a.along-b.along),partial:!!result.partial||allowed.length<sources.length,total:cum.at(-1)};
}
