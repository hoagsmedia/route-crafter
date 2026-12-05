// U.S. wilderness boundaries (scripts/refresh-wilderness.mjs) for the permit check: which wilderness areas a route
// enters, and where. Kept compact (each ring a Float64Array of lng,lat pairs, each area with its bounding box) and
// reread when the file changes, like lib/recgov.mjs. Read on the server only: a route never leaves it.
import {statSync,readFileSync} from 'node:fs';

const str=v=>typeof v==='string'?v.slice(0,200):'';
// Point in polygon (rings: outer first, then holes; even-odd across all rings is the same for valid polygons).
function inside(rings,lng,lat){let n=false;
  for(const r of rings)for(let i=0,j=r.length-2;i<r.length;j=i,i+=2){const xi=r[i],yi=r[i+1],xj=r[j],yj=r[j+1];
    if((yi>lat)!==(yj>lat)&&lng<(xj-xi)*(lat-yi)/(yj-yi)+xi)n=!n;}
  return n;}

export class Wilderness{
  constructor(file){this.file=file;this.mtime=0;this.areas=[];this.built=null;}
  load(){
    let st;try{st=statSync(this.file);}catch{this.areas=[];this.mtime=0;this.built=null;return;}
    if(st.mtimeMs===this.mtime)return;
    try{const data=JSON.parse(readFileSync(this.file,'utf8'));if(!Array.isArray(data?.features))throw Error('no features list');
      const areas=[];
      for(const f of data.features){const g=f?.geometry,p=f?.properties||{};if(!g||!p.name)continue;
        const polys=g.type==='Polygon'?[g.coordinates]:g.type==='MultiPolygon'?g.coordinates:[];
        const parts=[];let w=180,s=90,e=-180,n=-90;
        for(const poly of polys){const rings=[];let pw=180,ps=90,pe=-180,pn=-90;
          for(const ring of poly){if(!Array.isArray(ring)||ring.length<4)continue;const a=new Float64Array(ring.length*2);
            ring.forEach(([x,y],i)=>{a[2*i]=x;a[2*i+1]=y;if(x<pw)pw=x;if(x>pe)pe=x;if(y<ps)ps=y;if(y>pn)pn=y;});rings.push(a);}
          if(rings.length){parts.push({rings,box:[pw,ps,pe,pn]});w=Math.min(w,pw);s=Math.min(s,ps);e=Math.max(e,pe);n=Math.max(n,pn);}}
        if(parts.length)areas.push({id:str(String(p.id??'')),name:str(p.name),agency:str(p.agency),state:str(p.state),url:/^https?:\/\//.test(p.url||'')?str(p.url):'',box:[w,s,e,n],parts});}
      this.areas=areas;this.built=data.builtAt||new Date(st.mtimeMs).toISOString();
    }catch(e){console.error('Wilderness boundaries could not be read (keeping the last good copy):',e.message);}
    this.mtime=st.mtimeMs;
  }
  // The wilderness areas a path ({lat,lng} points) enters, in the order it first enters them, with the index of that
  // first point inside each.
  along(points){this.load();const out=new Map();
    let w=180,s=90,e=-180,n=-90;for(const p of points){w=Math.min(w,p.lng);e=Math.max(e,p.lng);s=Math.min(s,p.lat);n=Math.max(n,p.lat);}
    const near=this.areas.filter(a=>a.box[0]<=e&&a.box[2]>=w&&a.box[1]<=n&&a.box[3]>=s);
    if(!near.length)return [];
    points.forEach((p,i)=>{for(const a of near){if(out.has(a))continue;
      if(a.parts.some(pt=>p.lng>=pt.box[0]&&p.lng<=pt.box[2]&&p.lat>=pt.box[1]&&p.lat<=pt.box[3]&&inside(pt.rings,p.lng,p.lat)))out.set(a,i);}});
    return [...out].sort((x,y)=>x[1]-y[1]).map(([a,i])=>({id:a.id,name:a.name,agency:a.agency,state:a.state,url:a.url,at:i}));
  }
  get available(){this.load();return this.built!=null;}
}
