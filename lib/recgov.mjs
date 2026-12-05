import {permitBookingUrl} from './recgov-links.mjs';
// Recreation.gov trailheads, trail recreation areas and permit entry points (RIDB public export), built on the
// server by cluster/ridb/build-trails.py (scripts/refresh-ridb.sh) and mounted read-only. Points only: RIDB carries no
// trail lines. The file is reread when it changes, so a refresh needs no restart.
import {statSync,readFileSync} from 'node:fs';

const MAX_SPAN=2,LIMIT=400,TEXT=360,KINDS=new Set(['facility','recarea','permit-entrance']);
// A missing or blank query value is not 0.
const num=v=>typeof v==='number'?v:v==null||String(v).trim()===''?NaN:Number(v);
const str=v=>typeof v==='string'?v:'';
// Recreation.gov page for the record, where it has one.
const recreationUrl=p=>{const id=encodeURIComponent(p.id??'');
  if(p.kind==='recarea')return `https://www.recreation.gov/gateways/${id}`;
  if(p.kind==='permit-entrance')return p.facility?permitBookingUrl(p.facility):'';
  if(p.type==='Campground')return `https://www.recreation.gov/camping/campgrounds/${id}`;
  if(p.type==='Permit')return permitBookingUrl(p.id??'');
  return '';};
const clip=(s,max=TEXT)=>typeof s!=='string'?'':s.length>max?s.slice(0,max).replace(/\s+\S*$/,'')+'…':s;

// Only ordinary public web links are actionable in cards. Media stays a link until the hiker opens it.
const resources=rows=>(Array.isArray(rows)?rows:[]).flatMap(r=>{
  try{const u=new URL(r.url);if(!['https:','http:'].includes(u.protocol)||u.username||u.password)return [];}catch{return [];}
  return [{url:r.url,title:clip(r.title),type:clip(r.type),credit:clip(r.credit),description:clip(r.description)}];
});
export class RecGov{
  constructor(file){this.file=file;this.mtime=0;this.points=[];this.built=null;}
  load(){
    let st;try{st=statSync(this.file);}catch{this.points=[];this.mtime=0;this.built=null;return;}
    if(st.mtimeMs===this.mtime)return;
    try{
      const data=JSON.parse(readFileSync(this.file,'utf8'));
      // Records without a location stay in the file but cannot be shown on a map.
      if(!Array.isArray(data?.features))throw Error('no features list');
      // A malformed record is skipped, never the whole layer.
      this.points=data.features.filter(f=>{const c=f?.geometry?.type==='Point'&&f.geometry.coordinates;
          return Array.isArray(c)&&Number.isFinite(c[0])&&Number.isFinite(c[1])&&Math.abs(c[0])<=180&&Math.abs(c[1])<=90&&KINDS.has(f.properties?.kind);})
        .map(f=>{const p=f.properties,[lng,lat]=f.geometry.coordinates;
          return {lat,lng,kind:p.kind,id:String(p.id??''),name:str(p.name),type:str(p.type),activities:Array.isArray(p.activities)?p.activities.filter(a=>typeof a==='string'):[],
            phone:str(p.phone),district:str(p.district),town:str(p.town),code:str(p.code),updated:str(p.updated),
            facility:String(p.facility??''),recarea:String(p.recarea??''),reservable:typeof p.reservable==='boolean'?p.reservable:null,
            details:Object.entries(p.details||{}).filter(([,v])=>typeof v==='string').map(([name,v])=>({name,value:clip(v)})),
            links:resources(p.links),media:resources(p.media),description:clip(p.description),directions:clip(p.directions,240),permit:str(p.permit),url:recreationUrl(p)};});
      this.hasEntrances=this.points.some(p=>p.kind==='permit-entrance');
      this.built=new Date(st.mtimeMs).toISOString();
    }catch(e){console.error('Recreation.gov data could not be read (keeping the last good copy):',e.message);}
    this.mtime=st.mtimeMs;// a damaged file is not reread on every request; the next refresh replaces it
  }
  // [west,south,east,north] (numbers or query strings); a view wider than 2° is refused, as for fire perimeters. Only the
  // requested kinds count toward the limit, so a sparse kind is not crowded out by a dense one.
  within(bounds,kinds){
    const [w,s,e,n]=bounds.map(num),want=kinds==null?KINDS:new Set(String(kinds).split(',').filter(k=>KINDS.has(k)));
    if([w,s,e,n].some(x=>!Number.isFinite(x))||e<=w||n<=s||w<-180||e>180||s<-90||n>90)throw Error('Invalid map area.');
    if(e-w>MAX_SPAN||n-s>MAX_SPAN)throw Error('Zoom in to see Recreation.gov trailheads.');
    this.load();
    const hits=this.points.filter(p=>want.has(p.kind)&&p.lng>=w&&p.lng<=e&&p.lat>=s&&p.lat<=n);
    return {available:this.built!=null&&(want.size!==1||!want.has('permit-entrance')||this.hasEntrances),builtAt:this.built,truncated:hits.length>LIMIT,points:hits.slice(0,LIMIT),source:'Recreation.gov RIDB'};
  }
}
