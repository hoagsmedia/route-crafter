import {mend,metresPerPixel,terrainTileUrl} from './dem.js';
import {withTimeout} from './reachability.js';
// Ground under bridges, for the 3D view. Lidar "bare earth" has its bridge decks removed and the gap filled in, so the
// ground under an overpass bulges up to the deck: a road or trail passing beneath it seems to climb over the top.
// Measure each span on the original DEM before changing any tile or seating a deck.
const R=Math.PI/180,SIZE=256,END=3,APPROACH=14;
const BULGE=1.5,MAX_CUT=10,SIDE_SLOPE=.84,LONG=100,MAX_SPAN=240;
const lngOf=(px,z,x)=>(x*SIZE+px)/(SIZE*2**z)*360-180;
const latOf=(py,z,y)=>Math.atan(Math.sinh(Math.PI*(1-2*(y*SIZE+py)/(SIZE*2**z))))/R;
const pxOf=(lng,z,x)=>(lng+180)/360*SIZE*2**z-x*SIZE;
const pyOf=(lat,z,y)=>(1-Math.log(Math.tan(Math.PI/4+lat*R/2))/Math.PI)/2*SIZE*2**z-y*SIZE;
/** A short bridge (under SHORT metres) is one level deck, run OVER metres onto the road at each end. The road is rarely
 *  level there: it climbs, and tilts across its width. So the ground is "seated" to the deck: made level, at the deck's
 *  height, where the deck rests on it, and eased back to its own shape over SEAT_EASE metres of road beyond each end
 *  (and SEAT_SIDE metres out to each side). The painted road then runs dead level onto the deck at both ends. */
export const OVER=3,SHORT=60;
const SEAT_EASE=14,SEAT_SIDE=3,SEAT_EDGE=.6;
// The point m metres along a line (carried straight on past either end).
function spotOn(line,m){let done=0;for(let i=1;i<line.length;i++){const k=111320*Math.cos(line[i][1]*R),d=Math.hypot((line[i][0]-line[i-1][0])*k,(line[i][1]-line[i-1][1])*110540);if(!d)continue;
  if(m<=done+d||i===line.length-1){const t=(m-done)/d;return [line[i-1][0]+(line[i][0]-line[i-1][0])*t,line[i-1][1]+(line[i][1]-line[i-1][1])*t];}done+=d;}return line[0];}
/** The height a short bridge's deck is seated at: the average of the ground along its middle where it rests (both
 *  ends of the bridge and of its run onto the road). `sample([lng,lat])` is the ground before any carving. */
export function deckLevel(line,total,sample){const inset=Math.min(carveInset(total),total/2);
  const h=[-OVER,0,inset,total-inset,total,total+OVER].map(m=>sample(spotOn(line,m))).filter(Number.isFinite);return h.length?h.reduce((t,v)=>t+v,0)/h.length:NaN;}
const smooth=t=>{t=Math.max(0,Math.min(1,t));return t*t*(3-2*t);};
/** How fully the ground at a point is seated to a bridge's deck (0…1), from where it is beside the bridge's line. */
export const seatWeight=(s,off,total,half)=>smooth(1-(off-half-SEAT_EDGE)/SEAT_SIDE)*(s<-OVER?smooth((s+OVER+SEAT_EASE)/SEAT_EASE):s>total+OVER?smooth((total+OVER+SEAT_EASE-s)/SEAT_EASE):1);
/** How far in from each end of a bridge the ground starts being lowered, in metres (the ends stay on the embankment). */
export const carveInset=total=>Math.max(4,total*.12);
/** How far a point is from a line, in metres. */
export function offLine(c,line){const k=111320*Math.cos(c[1]*R);let best=Infinity;
  for(let i=1;i<line.length;i++){const ax=(line[i-1][0]-c[0])*k,ay=(line[i-1][1]-c[1])*110540,bx=(line[i][0]-c[0])*k,by=(line[i][1]-c[1])*110540,dx=bx-ax,dy=by-ay,l2=dx*dx+dy*dy;
    const t=l2?Math.max(0,Math.min(1,-(ax*dx+ay*dy)/l2)):0;best=Math.min(best,Math.hypot(ax+dx*t,ay+dy*t));}return best;}
/** Where a point is beside a line: [metres along it, metres off it]. Past either end the line is carried straight on,
 *  so "along" is below 0 before its start and above its length past its end. */
export function beside(c,line){const k=111320*Math.cos(c[1]*R);let best=[0,Infinity],done=0;
  for(let i=1;i<line.length;i++){const ax=(line[i-1][0]-c[0])*k,ay=(line[i-1][1]-c[1])*110540,dx=(line[i][0]-line[i-1][0])*k,dy=(line[i][1]-line[i-1][1])*110540,len=Math.hypot(dx,dy);if(!len)continue;
    let t=-(ax*dx+ay*dy)/len;if(i>1)t=Math.max(0,t);if(i<line.length-1)t=Math.min(len,t);
    const off=Math.hypot(ax+dx/len*t,ay+dy/len*t);if(off<best[1])best=[done+t,off];done+=len;}return best;}
const lengthOf=line=>line.slice(1).reduce((t,c,i)=>t+Math.hypot((c[0]-line[i][0])*111320*Math.cos(c[1]*R),(c[1]-line[i][1])*110540),0);
// Two pieces of one road (end to end, or one lying along the other), not two roads side by side.
const inLine=(a,b)=>[a.line[0],a.line.at(-1)].every(c=>beside(c,b.line)[1]<2.5)||[a.line[0],a.line.at(-1)].some(c=>[b.line[0],b.line.at(-1)].some(d=>offLine(c,[d,d])<2.5));
/** Moves each edge pixel of an elevation tile (Terrarium RGBA, in place) out to the tile's edge: half a pixel further
 *  along the slope just inside. 3D samples a tile's edge at its outermost pixels, which sit half a pixel in; next to a
 *  tile of another zoom (whose pixels are a different size) the two sides then read the ground at different places,
 *  hundreds of metres apart on coarse tiles, and the skirt between them shows as a wall. Moved to the edge, both sides
 *  read the same line (measured at Lone Pine Creek: the mismatch where zoom 10 meets 12 halves, 15 m to 7.5 m). */
export function seatEdges(data){
  const n=SIZE,h=new Float32Array(n*n);for(let i=0;i<h.length;i++)h[i]=data[i*4]*256+data[i*4+1]+data[i*4+2]/256-32768;
  const out=h.slice(),ext=(a,b)=>a+Math.max(-60,Math.min(60,(a-b)/2));
  for(let j=0;j<n;j++){out[j*n]=ext(h[j*n],h[j*n+1]);out[j*n+n-1]=ext(h[j*n+n-1],h[j*n+n-2]);}
  for(let i=0;i<n;i++){out[i]=ext(out[i],out[n+i]);out[(n-1)*n+i]=ext(out[(n-1)*n+i],out[(n-2)*n+i]);}
  const put=i=>{const v=Math.max(0,Math.min(65535.99,out[i]+32768)),k=i*4;data[k]=Math.floor(v/256);data[k+1]=Math.floor(v)%256;data[k+2]=Math.floor((v-Math.floor(v))*256);};
  for(let i=0;i<n;i++){put(i);put((n-1)*n+i);put(i*n);put(i*n+n-1);}
  return data;
}
const decode=data=>{const h=new Float32Array(SIZE*SIZE);for(let i=0;i<h.length;i++)h[i]=data[i*4]*256+data[i*4+1]+data[i*4+2]/256-32768;return h;};

const wrap=(x,n)=>(x%n+n)%n;
const nearestCopy=(x,ref,period)=>x+period*Math.round((ref-x)/period);
export function unwrapLine(line){
  const ref=line[0][0];
  return line.some(([lng])=>Math.abs(lng-ref)>180)?line.map(([lng,lat])=>[nearestCopy(lng,ref,360),lat]):line;
}
export function eligibleBridge(span){
  const p=span.props??span.properties??span;
  if([p.kind,p.kind_detail,p.bridge,p.man_made,p.waterway,p.footway,p.highway,p['bridge:structure']].some(v=>
    ['pipeline','boardwalk','pier'].includes(v)))return false;
  // Untagged geometry is also accepted by the stand-alone tile carver.
  return (!span.props&&!span.properties&&!p.kind)||['highway','major_road','minor_road','path','rail'].includes(p.kind);
}

function bounds(line,z,pad){
  const xs=line.map(c=>pxOf(c[0],z,0)),ys=line.map(c=>pyOf(c[1],z,0));
  return {left:Math.min(...xs)-pad,right:Math.max(...xs)+pad,top:Math.min(...ys)-pad,bottom:Math.max(...ys)+pad};
}
const overlaps=(a,b)=>a.left<=b.right&&b.left<=a.right&&a.top<=b.bottom&&b.top<=a.bottom;

function geometry(span,z){
  if(!eligibleBridge(span)||!Number.isFinite(span.half)||span.half<=0||span.half>12||span.line.length<2)return null;
  const {half}=span;
  const line=unwrapLine(span.line),total=lengthOf(line);
  if(!(total>=4&&total<=MAX_SPAN))return null;
  const mpp=40075016.7*Math.cos(line[0][1]*R)/(SIZE*2**z);
  if(mpp>Math.min(half,total/8))return null;
  const reach=half+MAX_CUT/SIDE_SLOPE;
  const footprint=bounds(line,z,(Math.max(reach,half+SEAT_SIDE+SEAT_EDGE+OVER+SEAT_EASE)+1)/mpp);
  return {line,half,total,mpp,reach,footprint};
}

// The same absolute tile rectangle is required by every tile displaying this span.
// Include approach shoulders and the extra width to clear an adjacent carriageway.
function dependencies(g,z,paired){
  // Far evidence is perpendicular to the deck. Extending a square by 60 m
  // at the ends would make even an interior span wait on unrelated tiles.
  const pad=APPROACH+g.half+12+(paired?24:0)+2*g.mpp;
  const b=bounds(g.line,z,pad/g.mpp),k=111320*Math.cos(g.line[0][1]*R);
  for(let i=1;i<g.line.length;i++){
    const a=g.line[i-1],c=g.line[i],dx=(c[0]-a[0])*k,dy=(c[1]-a[1])*110540,len=Math.hypot(dx,dy);
    if(!len)continue;
    const d=(g.half+60)/len;
    for(const p of [a,c])for(const sign of [-1,1]){
      const x=pxOf(p[0]-sign*dy*d/k,z,0),y=pyOf(p[1]+sign*dx*d/110540,z,0);
      b.left=Math.min(b.left,x-1);b.right=Math.max(b.right,x+1);
      b.top=Math.min(b.top,y-1);b.bottom=Math.max(b.bottom,y+1);
    }
  }
  const tiles=[],n=2**z;
  for(let y=Math.max(0,Math.floor(b.top/SIZE));y<=Math.min(n-1,Math.floor(b.bottom/SIZE));y++)
    for(let x=Math.floor(b.left/SIZE);x<=Math.floor(b.right/SIZE);x++)tiles.push([wrap(x,n),y]);
  return tiles;
}

function planSpan(g,others,z,tiles){
  const {line,half,total,mpp}=g,ref=line[0],k=111320*Math.cos(ref[1]*R);
  const sample=c=>{
    const x=wrap(Math.floor(pxOf(c[0],z,0)),SIZE*2**z),y=Math.floor(pyOf(c[1],z,0));
    return tiles.get(Math.floor(x/SIZE)+','+Math.floor(y/SIZE))?.[(y%SIZE)*SIZE+x%SIZE]??NaN;
  };
  const coords=(x,y)=>[ref[0]+x/k,ref[1]+y/110540];
  function section(x,y,ux,uy){
    const centre=sample(coords(x,y));
    const side=sign=>{
      // Step past a mapped twin's bank only. Height never selects the sample location.
      for(let d=half+12;d<=half+36;d+=4){
        const c=coords(x-sign*uy*d,y+sign*ux*d);
        if(!others.some(o=>{const [s,off]=beside(c,o.line);return s>=-3*APPROACH&&s<=o.total+3*APPROACH&&off<=o.half+12;}))
          return {d,h:sample(c)};
      }
      return {d:0,h:NaN};
    };
    const left=side(1),right=side(-1),slope=(left.h-right.h)/(left.d+right.d);
    return {centre,floor:right.h+right.d*slope,slope,high:Math.max(left.h,right.h)};
  }
  const segments=[];
  let along=0;
  for(let i=1;i<line.length;i++){
    const a=line[i-1],b=line[i],x=(a[0]-ref[0])*k,y=(a[1]-ref[1])*110540;
    const dx=(b[0]-a[0])*k,dy=(b[1]-a[1])*110540,len=Math.hypot(dx,dy);
    if(!len)continue;
    segments.push({x,y,ux:dx/len,uy:dy/len,len,along,box:bounds([a,b],z,(g.reach+1)/mpp)});
    along+=len;
  }
  const at=(seg,t)=>section(seg.x+t*seg.ux,seg.y+t*seg.uy,seg.ux,seg.uy);
  const start=at(segments[0],-APPROACH),last=segments.at(-1),end=at(last,last.len+APPROACH);
  // On a built-up approach the centreline still rides the bank. Require two low
  // shoulders at BOTH approaches before using their natural cross-grade.
  const banked=total<=LONG&&[start,end].every(v=>v.centre-v.high>=BULGE);
  const h0=banked?start.floor:start.centre,h1=banked?end.floor:end.centre;
  const deck0=sample(line[0]),deck1=sample(line.at(-1));
  const level=total<SHORT?deckLevel(line,total,sample):NaN,inset=carveInset(total);
  const seats=Number.isFinite(level)?{...g,segments:[],others,level,inset,k,ref,evidence:false}:null;
  let supported=0,interior=0,open=false,atGrade=false;
  for(const seg of segments){
    const count=Math.max(1,Math.ceil(seg.len/Math.max(2,mpp)));
    seg.profile=[];
    for(let i=0;i<=count;i++){
      const t=seg.len*i/count,s=seg.along+t,v=at(seg,t);
      let approach=h0+(h1-h0)*(s+APPROACH)/(total+2*APPROACH);
      const deck=total<SHORT?level:deck0+(deck1-deck0)*s/total;
      if(![v.centre,v.high,v.floor,approach,deck,start.high,end.high].every(Number.isFinite))return seats;
      // An at-grade deck can have the same height as both approaches. A
      // depressed crossing must stay low on BOTH sides, from the near
      // shoulders through intermediate samples to 60 m beyond the deck edge.
      let sustained=false;
      if(!banked&&Math.min(approach,v.centre)-v.high>BULGE){
        let high=v.high;
        for(const offset of [24,36,48,60])for(const sign of [-1,1]){
          const d=sign*(half+offset);
          const h=sample(coords(seg.x+t*seg.ux-d*seg.uy,seg.y+t*seg.uy+d*seg.ux));
          high=Math.max(high,h);
        }
        if(Math.min(approach,v.centre)-high>BULGE){
          approach=high;sustained=true;
        }
      }
      const rise=Math.min(v.centre-v.high,v.centre-approach,deck-v.floor);
      const weight=smooth((rise-BULGE)/BULGE);
      seg.profile.push({...v,weight,deck,approach,sustained});
      if(s>=inset&&s<=total-inset){
        interior++;
        if(weight>0){supported++;if(sustained)atGrade=true;}
        const endGrade=deck0+(deck1-deck0)*s/total;
        if(endGrade-v.centre>=BULGE&&endGrade-v.high>=BULGE)open=true;
      }
    }
  }
  if(total>LONG&&supported!==interior){
    if(!atGrade)return null;
    // A local crossing justifies an opening only where its low sides continue.
    for(const seg of segments)for(const v of seg.profile)if(!v.sustained)v.weight=0;
  }
  if(!supported)return open&&seats?{...seats,evidence:true}:seats;
  return {...g,segments,others,level,inset,k,ref,evidence:supported>0||open};
}

function rasterize(data,z,x,y,plans,raw){
  if(!plans.length)return false;
  const seated=raw.slice(),hold=new Float32Array(raw.length);
  const originY=y*SIZE;
  const lng=Array.from({length:SIZE},(_,i)=>lngOf(i+.5,z,x));
  const lat=Array.from({length:SIZE},(_,j)=>latOf(j+.5,z,y));
  function visit(box,fn){
    const originX=nearestCopy(x*SIZE,(box.left+box.right-SIZE)/2,SIZE*2**z);
    const left=Math.max(0,Math.floor(box.left-originX)),right=Math.min(SIZE-1,Math.ceil(box.right-originX));
    const top=Math.max(0,Math.floor(box.top-originY)),bottom=Math.min(SIZE-1,Math.ceil(box.bottom-originY));
    for(let j=top;j<=bottom;j++)for(let i=left;i<=right;i++)fn(i,j,j*SIZE+i);
  }
  for(const {line,half,total,level,inset,footprint,evidence} of plans){
    if(total>=SHORT)continue;
    visit(footprint,(i,j,idx)=>{
      const [s,off]=beside([nearestCopy(lng[i],line[0][0],360),lat[j]],line);
      // Seat only the abutments and their approaches. An already open passage
      // must retain its original floor, including where it crosses a tile seam.
      const w=seatWeight(s,off,total,half)*smooth(1-(Math.min(s,total-s)-inset)/END);
      if(w>hold[idx]){
        const delta=level-raw[idx];
        hold[idx]=w;seated[idx]=raw[idx]+w*(evidence?delta:Math.max(-BULGE,Math.min(BULGE,delta)));
      }
    });
  }
  const out=seated.slice();
  for(const {segments,others,ref,k,total,half,inset,reach,mpp} of plans){
    for(const seg of segments)visit(seg.box,(i,j,idx)=>{
      const lon=nearestCopy(lng[i],ref[0],360);
      const dx=(lon-ref[0])*k-seg.x,dy=(lat[j]-ref[1])*110540-seg.y;
      const t=dx*seg.ux+dy*seg.uy,s=seg.along+t,across=dy*seg.ux-dx*seg.uy,off=Math.abs(across);
      if(t<0||t>seg.len||s<=inset||s>=total-inset||off>=reach)return;
      const profile=seg.profile,n=profile.length-1,u=t/seg.len*n,a=Math.min(n-1,Math.floor(u)),f=u-a;
      const lo=profile[a],hi=profile[a+1],lerp=(a,b)=>a+(b-a)*f;
      const floor=lerp(lo.floor,hi.floor)+across*lerp(lo.slope,hi.slope);
      if(raw[idx]-floor<=BULGE||raw[idx]-lerp(lo.approach,hi.approach)<=BULGE)return;
      const depth=Math.min(MAX_CUT,raw[idx]-floor,lerp(lo.deck,hi.deck)-floor);
      // 0.84 m rise per metre of run (40 degrees), with the floor open across the road width.
      const cut=depth*lerp(lo.weight,hi.weight)-Math.max(0,off-half)*SIDE_SLOPE;
      if(cut<=0)return;
      const wall=Math.max(END,1.5*mpp);
      let w=Math.min(1,(Math.min(s,total-s)-inset)/wall);
      for(const o of others){
        const [so,oo]=beside([lon,lat[j]],o.line);
        if(so>=-APPROACH&&so<=o.total+APPROACH)
          w=Math.min(w,Math.max(0,(Math.min(so,o.total-so)-carveInset(o.total))/wall,(oo-o.half-1)*SIDE_SLOPE/Math.max(1,depth)));
      }
      out[idx]=Math.min(out[idx],raw[idx]-w*cut);
    });
  }
  let changed=false;
  for(let i=0;i<out.length;i++){
    const v=Math.round((out[i]+32768)*256);
    if(v===(raw[i]+32768)*256)continue;
    changed=true;data[4*i]=v>>>16;data[4*i+1]=(v>>>8)&255;data[4*i+2]=v&255;
  }
  return changed;
}

const touchesTile=(g,z,x,y)=>{
  const tx=nearestCopy(x,g.footprint.left/SIZE,2**z);
  return overlaps(g.footprint,{left:tx*SIZE,right:(tx+1)*SIZE,top:y*SIZE,bottom:(y+1)*SIZE});
};
function nearby(g,all,z){
  const world=SIZE*2**z,others=[];
  for(const o of all){
    if(o===g)continue;
    const copies=Math.round((g.footprint.left-o.footprint.left)/world);
    const box=o.footprint;
    if(!overlaps(g.footprint,{...box,left:box.left+copies*world,right:box.right+copies*world}))continue;
    const aligned=copies?{...o,line:o.line.map(([lng,lat])=>[lng+copies*360,lat])}:o;
    if(!inLine(g,aligned)&&!inLine(aligned,g))others.push(aligned);
  }
  return others;
}
/** Lower confirmed bridge fill in one Terrarium tile. around(dx,dy) supplies original
 * decoded neighbours. A missing tile disables the entire span, including its seats. */
export function carve(data,z,x,y,spans,around){
  const all=spans.map(s=>geometry(s,z)).filter(Boolean);
  const near=all.filter(g=>touchesTile(g,z,x,y));
  if(!near.length)return false;
  const raw=decode(data),plans=[];
  for(const g of near){
    const others=nearby(g,all,z),required=dependencies(g,z,others.length),tiles=new Map();
    for(const [tx,ty] of required){
      const h=tx===x&&ty===y?raw:around?.(nearestCopy(tx,x,2**z)-x,ty-y);
      if(h)tiles.set(tx+','+ty,h);else break;
    }
    if(tiles.size!==required.length)continue;
    const plan=planSpan(g,others,z,tiles);if(plan)plans.push(plan);
  }
  return rasterize(data,z,x,y,plans,raw);
}

/** The 3D terrain's tile loader: `rcdem://z/x/y` tiles are the server's, carved under the bridges added with addSpans().
 *  A tile no bridge touches is passed through untouched. `ground(lng,lat)` reads the uncarved ground of carved tiles
 *  (elsewhere the map's own ground is the same), for where the decks meet it. */
// ---- Coarse ground first (Phase 2 of the "evolving" terrain) ----
// A few tiles three zooms out are fetched when 3D opens or jumps far (`warm`). While a detailed tile is slow, the map is
// given that coarse ground cut and smoothed to the tile (kept 2 s, then MapLibre asks again and gets the real one), so
// mountains have their shape at once and sharpen in place. A tile that fails comes back as the coarse ground, or as
// level ground when there is none: never an error, never a hole.
const ground=new Map(),warming=new Set(),SLOW=250;
/** A tile's worth of Terrarium pixels read off a coarser tile (heights interpolated, not colours). */
export function fromCoarse(src,d,x,y){
  const out=new Uint8ClampedArray(SIZE*SIZE*4),f=2**d,ox=(x%f)*SIZE,oy=(y%f)*SIZE;
  const h=(i,j)=>{const k=(Math.min(SIZE-1,Math.max(0,j))*SIZE+Math.min(SIZE-1,Math.max(0,i)))*4;return src[k]*256+src[k+1]+src[k+2]/256;};
  for(let j=0;j<SIZE;j++)for(let i=0;i<SIZE;i++){
    const sx=(ox+i+.5)/f-.5,sy=(oy+j+.5)/f-.5,x0=Math.floor(sx),y0=Math.floor(sy),fx=sx-x0,fy=sy-y0;
    const v=h(x0,y0)*(1-fx)*(1-fy)+h(x0+1,y0)*fx*(1-fy)+h(x0,y0+1)*(1-fx)*fy+h(x0+1,y0+1)*fx*fy,k=(j*SIZE+i)*4;
    out[k]=Math.floor(v/256);out[k+1]=Math.floor(v)%256;out[k+2]=Math.floor((v-Math.floor(v))*256);out[k+3]=255;}
  return out;
}
/** The coarse stand-in for tile z/x/y from the nearest warmed ancestor, or null. */
export function standIn(z,x,y,tiles=ground){
  for(let d=1;d<=6&&z-d>=0;d++){const src=tiles.get(`${z-d}/${x>>d}/${y>>d}`);if(src)return fromCoarse(src,d,x,y);}
  return null;
}
/** Ground for a tile whose own download failed: the nearest warmed ancestor, else one coarse ancestor fetched now
 *  (`load(z,x,y)` → its pixels or null). null when there is truly nothing: never level ground, which stood as a
 *  sea-level plain with cliff walls beside the real mountains. */
export async function fallbackGround(z,x,y,load,tiles=ground){
  const warmed=standIn(z,x,y,tiles);if(warmed)return warmed;
  const d=Math.min(3,z);if(!d)return null;
  const key=`${z-d}/${x>>d}/${y>>d}`,src=await Promise.resolve(load(z-d,x>>d,y>>d)).catch(()=>null);
  if(!src)return null;
  tiles.set(key,src);if(tiles.size>48)tiles.delete(tiles.keys().next().value);
  return fromCoarse(src,d,x,y);
}
/** The coarse tiles to warm, three zooms out from the terrain tiles the camera is about to ask for: those covering
 *  `area` ({west,south,east,north}: the camera's footprint, horizon side included), nearest the centre first, 16 at
 *  most. Without an area (3D is still opening), the 3×3 block around the place. */
export function coarseTiles(lng,lat,zoom,area){
  const z=Math.max(0,Math.min(12,Math.floor(zoom)-2)),n=2**z,col=l=>Math.floor((l+180)/360*n),row=l=>Math.floor(pyOf(Math.max(-85,Math.min(85,l)),z,0)/SIZE);
  const cx=col(lng),cy=row(lat),ok=area&&[area.west,area.south,area.east,area.north].every(Number.isFinite)&&area.east>=area.west&&area.north>=area.south;
  // Never more than a 13×13 block is listed, however far a low camera sees.
  const x0=ok?Math.max(cx-6,col(area.west)):cx-1,x1=ok?Math.min(cx+6,col(area.east)):cx+1,y0=ok?Math.max(cy-6,row(area.north)):cy-1,y1=ok?Math.min(cy+6,row(area.south)):cy+1,out=new Map();
  for(let y=Math.max(0,y0);y<=Math.min(n-1,y1);y++)for(let x=x0;x<=x1;x++){const t=[z,(x%n+n)%n,y];out.set(t.join('/'),{t,d:Math.hypot(x-cx,y-cy)});}
  return [...out.values()].sort((a,b)=>a.d-b.d).slice(0,16).map(o=>o.t);
}
// Detailed tiles are asked for nearest first (MapLibre's order); only so many are on the wire at once, fewer on a phone.
// The server holds a tile still being cut for up to 350 ms before answering with a stand-in, so most requests are
// waiting, not downloading: with 12 at once a view's re-asks queued for 6-11 s on a first visit (measured).
const LIMIT=typeof matchMedia==='function'&&matchMedia('(pointer:coarse)').matches?12:24;
const visibleQueue=[],dependencyQueue=[];
let active=0,activeDependencies=0;
function drain(){
  while(active<LIMIT){
    const job=visibleQueue.shift()??(activeDependencies<2&&dependencyQueue.shift());
    if(!job)break;
    job.signal?.removeEventListener('abort',job.cancel);
    active++;
    if(job.dependency)activeDependencies++;
    job.resolve();
  }
}
function promote(signal){
  const i=dependencyQueue.findIndex(job=>job.signal===signal);
  if(i<0)return;
  const [job]=dependencyQueue.splice(i,1);
  job.dependency=false;visibleQueue.push(job);drain();
}
// Visible requests go first. At most two additional downloads can occupy
// slots for a span, and a queued dependency can become visible in a pan.
async function queued(url,signal,sent,dependency=false){
  signal?.throwIfAborted();
  const job={signal,dependency};
  await new Promise((resolve,reject)=>{
    job.resolve=resolve;
    job.cancel=()=>{
      const queue=job.dependency?dependencyQueue:visibleQueue;
      queue.splice(queue.indexOf(job),1);reject(abortError(signal));
    };
    signal?.addEventListener('abort',job.cancel,{once:true});
    (dependency?dependencyQueue:visibleQueue).push(job);drain();
  });
  try{
    sent();
    const response=await fetch(url,{signal:withTimeout(signal,60000),priority:job.dependency?'low':'auto'});
    return await readTile(response);
  }
  finally{active--;if(job.dependency)activeDependencies--;drain();}
}
const abortError=signal=>signal?.reason instanceof Error&&signal.reason.name==='AbortError'?signal.reason:new DOMException('Aborted','AbortError');
// One download per tile, however many ask (the terrain and its shading ask for the same tile at once). A caller that
// gives up (MapLibre cancels tiles by the dozen in a fast pan) gets an AbortError, which is no failure; the download
// itself stops only when nobody is left waiting, unless someone asked for it to be kept (`keep`, after a stand-in).
// A stopped download is forgotten at once: a request arriving before it settles starts its own, never joining the abort.
const inflight=new Map();
async function readTile(r){
  if(!r.ok)return {status:r.status};
  return {blob:await r.blob(),cacheControl:r.headers.get('Cache-Control')||undefined,expires:r.headers.get('Expires')||undefined,
    mended:r.headers.get('X-Terrain-Mended')==='1',coarse:r.headers.has('X-Terrain-Stopgap')||r.headers.has('X-RC-Scaled')};
}
export function sharedTile(url,signal,get,dependency=false){
  let job=inflight.get(url);
  if(!job){const control=new AbortController();let sent;job={users:0,keep:false,control,sent:new Promise(r=>{sent=r;})};
    const load=get?get(url,control.signal,sent).then(readTile):queued(url,control.signal,sent,dependency);
    job.promise=load.finally(()=>{if(inflight.get(url)===job)inflight.delete(url);});
    job.promise.catch(()=>{});inflight.set(url,job);}
  if(!dependency)promote(job.control.signal);
  const mine=job;mine.users++;
  const done=new Promise((resolve,reject)=>{
    const quit=()=>{reject(abortError(signal));if(!--mine.users&&!mine.keep){mine.control.abort();if(inflight.get(url)===mine)inflight.delete(url);}};
    if(signal?.aborted)return quit();
    signal?.addEventListener('abort',quit,{once:true});
    mine.promise.then(resolve,reject).finally(()=>signal?.removeEventListener('abort',quit));});
  done.catch(()=>{});
  return {sent:mine.sent,done,keep(){mine.keep=true;}};
}
const sleep=(ms,signal)=>new Promise((resolve,reject)=>{const t=setTimeout(resolve,ms);signal?.addEventListener('abort',()=>{clearTimeout(t);reject(abortError(signal));},{once:true});});
// A coarse tile's pixels, fetched and kept (the browser only: it needs a canvas).
const coarseOptions={premultiplyAlpha:'none',colorSpaceConversion:'none'};
async function loadCoarse(z,x,y){
  const key=`${z}/${x}/${y}`;if(ground.has(key))return ground.get(key);
  const r=await fetch(terrainTileUrl(key),{signal:withTimeout(null,60000)});if(!r.ok)return null;
  const bitmap=await createImageBitmap(await r.blob(),coarseOptions);
  const canvas=typeof OffscreenCanvas==='function'?new OffscreenCanvas(SIZE,SIZE):Object.assign(document.createElement('canvas'),{width:SIZE,height:SIZE});
  const ctx=canvas.getContext('2d',{willReadFrequently:true});ctx.drawImage(bitmap,0,0);bitmap.close?.();
  const data=ctx.getImageData(0,0,SIZE,SIZE).data;ground.set(key,data);if(ground.size>48)ground.delete(ground.keys().next().value);
  return data;
}

export function carvedTerrain(gl){
  const state=carvedTerrain.state??={spans:new Map(),version:0,raw:new Map()};
  const carvedUrl=()=>`rcdem://{z}/{x}/{y}?v=${state.version}`;
  if(!carvedTerrain.registered){carvedTerrain.registered=true;
    // One drawing surface for every tile. OffscreenCanvas is missing before iOS 16.4: a page canvas does the same job.
    let surface=null;const context=()=>{surface??=typeof OffscreenCanvas==='function'?new OffscreenCanvas(SIZE,SIZE):Object.assign(document.createElement('canvas'),{width:SIZE,height:SIZE});
      return surface.getContext('2d',{willReadFrequently:true});};
    const options={premultiplyAlpha:'none',colorSpaceConversion:'none'};
    const bitmapOf=blob=>createImageBitmap(blob,options);
    const read=async blob=>{const bitmap=await bitmapOf(blob);
      const ctx=context();ctx.clearRect(0,0,SIZE,SIZE);ctx.drawImage(bitmap,0,0);bitmap.close?.();return ctx.getImageData(0,0,SIZE,SIZE);};
    const keep=(key,h)=>{state.raw.delete(key);state.raw.set(key,h);if(state.raw.size>96)state.raw.delete(state.raw.keys().next().value);return h;};
    const loading=new Map();
    function original(z,x,y){
      x=wrap(x,2**z);
      const key=`${z}/${x}/${y}`;
      if(state.raw.has(key))return state.raw.get(key);
      if(!loading.has(key)){
        const load=async()=>{
          const r=await sharedTile(terrainTileUrl(key),undefined,undefined,true).done;
          if(!r.blob||r.coarse)return null;
          const image=await read(r.blob);
          if(!r.mended)mend(image.data,metresPerPixel(z,y));
          return keep(key,decode(image.data));
        };
        loading.set(key,load().catch(()=>null).finally(()=>loading.delete(key)));
      }
      return loading.get(key);
    }
    // terrain-tools announces the live scene when it opens and clears it on exit.
    let scene;
    const carvedSource=()=>{
      const source=scene?.getSource('terrain');
      return source?.tiles?.some(url=>url.startsWith('rcdem://')&&!url.includes('flat=1'))?source:null;
    };
    globalThis.window?.addEventListener('terrain-scene',event=>{
      scene=event.detail;
      const source=carvedSource();
      if(source&&!source.tiles.includes(carvedUrl()))source.setTiles([carvedUrl()]);
    });
    function plansAt(z){
      state.byZoom??=new Map();
      if(!state.byZoom.has(z))state.byZoom.set(z,{
        all:[...state.spans.values()].map(s=>geometry(s,z)).filter(Boolean),plans:new Map(),failures:new Map()
      });
      return state.byZoom.get(z);
    }
    function prepared(g,z,index){
      if(!index.plans.has(g)){
        const others=nearby(g,index.all,z),required=dependencies(g,z,others.length);
        const pending=Promise.all(required.map(([tx,ty])=>original(z,tx,ty))).then(heights=>{
          if(heights.some(h=>!h)){
            // All adjoining tiles use the same uncut fallback during backoff.
            const failures=index.failures.get(g)??0;
            index.failures.set(g,failures+1);
            setTimeout(()=>{
              index.plans.delete(g);
              if(state.byZoom.get(z)===index&&carvedSource())prepared(g,z,index);
            },Math.min(30000,1000*2**failures));
            return null;
          }
          const plan=planSpan(g,others,z,new Map(required.map((p,i)=>[p.join(','),heights[i]])));
          if(index.failures.delete(g)&&state.byZoom.get(z)===index){
            state.version++;
            carvedSource()?.setTiles([carvedUrl()]);
          }
          return plan;
        });
        index.plans.set(g,pending);
      }
      return index.plans.get(g);
    }
    gl.addProtocol('rcdem',async(params,abort)=>{const [z,x,y]=params.url.replace('rcdem://','').split(/[/?]/).map(Number);
      // The hillshade's tiles (shade=1) keep their edges: seated edges are for the 3D mesh, and shading them draws a line along every tile edge.
      const url=terrainTileUrl(`${z}/${x}/${y}`),seat=/[?&]shade=1/.test(params.url)?d=>d:seatEdges,asTile=async(pixels,cacheControl)=>({data:await createImageBitmap(new ImageData(seat(pixels),SIZE,SIZE),options),cacheControl});
      // The tile itself, or null when its download failed (a server error such as 503 "Terrain is busy", or no network).
      const ask=()=>{const tile=sharedTile(url,abort.signal);return {tile,real:tile.done.then(v=>v.blob?v:null,()=>null)};};
      let {tile,real}=ask();
      // Slow, counted from when the request is really sent (not while it waits its turn): the coarse ground now, the
      // real tile on MapLibre's next ask (its download carries on into the cache).
      let res=await Promise.race([real,tile.sent.then(()=>new Promise(resolve=>setTimeout(resolve,SLOW)))]);
      if(res===undefined){const coarse=standIn(z,x,y);
        if(coarse&&!abort.signal.aborted){tile.keep();return asTile(coarse,'max-age=2');}
        res=await real;}
      abort.signal.throwIfAborted();// cancelled by a pan: not a failure, nothing shown, nothing reported
      if(!res){
        // Really failed. Coarser real ground stands in (asked for again in half a minute): never level ground.
        const coarse=await fallbackGround(z,x,y,loadCoarse);abort.signal.throwIfAborted();
        if(coarse)return asTile(coarse,'max-age=30');
        // Nothing to stand in: the request stays open (MapLibre keeps drawing the parent tile it has) and is tried
        // again a few times, ever more slowly. Then it fails quietly: no flat ground and no toast.
        for(const wait of [3000,8000,20000]){await sleep(wait,abort.signal);({tile,real}=ask());res=await real;abort.signal.throwIfAborted();if(res)break;}
        if(!res)throw Object.assign(Error('Elevation tile unavailable'),{rcQuiet:true});
      }
      // Keep the server's caching (a stand-in tile is refreshed after 10 minutes).
      const {cacheControl,expires}=res;
      const index=/[?&]flat=1/.test(params.url)||res.coarse?null:plansAt(z);
      const near=index?.all.filter(g=>touchesTile(g,z,x,y));
      const image=await read(res.blob);
      if(!res.mended)mend(image.data,metresPerPixel(z,y));
      if(near?.length){
        const raw=keep(`${z}/${x}/${y}`,decode(image.data));
        const plans=await Promise.all(near.map(g=>prepared(g,z,index)));
        abort.signal.throwIfAborted();
        rasterize(image.data,z,x,y,plans.filter(Boolean),raw);
      }
      seat(image.data);
      return {data:await createImageBitmap(image,options),cacheControl,expires};});}
  return {
    url:(flat=false,shade=false)=>flat?`rcdem://{z}/{x}/{y}?flat=1${shade?'&shade=1':''}`:carvedUrl(),
    /** Fetches the coarse ground for a view (at most 16 small requests, once each), ahead of the detailed tiles. */
    warm(lng,lat,zoom,area){
      for(const [z,x,y] of coarseTiles(lng,lat,zoom,area)){const key=`${z}/${x}/${y}`;if(ground.has(key)||warming.has(key))continue;warming.add(key);
        loadCoarse(z,x,y).catch(()=>{}).finally(()=>warming.delete(key));}
    },
    /** Adds the bridges in view; true when one was new (the tiles then need loading again). The same bridge, cut
     *  differently by another map tile, is not new. The least recently seen are forgotten past 400, never one in view. */
    addSpans(spans){let added=false;const now=new Set();
      for(const s of spans){if(!eligibleBridge(s))continue;now.add(s.key);if(state.spans.has(s.key)){const v=state.spans.get(s.key);state.spans.delete(s.key);state.spans.set(s.key,v);continue;}
        // When a joined span arrives, retire every shorter tile fragment it
        // contains. Otherwise an old short seat can survive the long-span veto.
        const matches=[...state.spans.values()].filter(o=>Math.abs(o.half-s.half)<.01);
        const covered=(piece,whole)=>[piece.line[0],piece.line[Math.floor(piece.line.length/2)],piece.line.at(-1)].every(c=>offLine(c,whole.line)<2.5);
        const same=matches.find(o=>o.total>=s.total-1&&covered(s,o));
        if(same){now.add(same.key);state.spans.delete(same.key);state.spans.set(same.key,same);continue;}
        for(const o of matches)if(s.total>=o.total-1&&covered(o,s))state.spans.delete(o.key);
        state.spans.set(s.key,s);added=true;}
      for(const key of state.spans.keys()){if(state.spans.size<=400)break;if(!now.has(key)){state.spans.delete(key);added=true;}}
      if(added){state.version++;state.byZoom?.clear();}return added;},
    ground(lng,lat){for(let z=17;z>=13;z--){const n=2**z,worldX=Math.floor((lng+180)/360*n),tx=wrap(worldX,n),ty=Math.floor(pyOf(lat,z,0)/SIZE),h=state.raw.get(`${z}/${tx}/${ty}`);
      if(h)return h[Math.max(0,Math.min(SIZE-1,Math.floor(pyOf(lat,z,ty))))*SIZE+Math.max(0,Math.min(SIZE-1,Math.floor(pxOf(lng,z,worldX))))];}return NaN;}};
}
