import {parentPort} from 'node:worker_threads';
import {PNG} from 'pngjs';

// What one satellite look says about one pixel (the bands snow.mjs asks for): how much of it is snow (0–1), or -1 when
// it cannot tell. Cloud, cloud shadow and missing data never count as bare ground; neither does deep mountain shade,
// where snow and rock are both dark.
const CLOUDED=new Set([0,1,3,8,9,10]),WATER=6;
const ease=(a,b,v)=>{const t=Math.max(0,Math.min(1,(v-a)/(b-a)));return t*t*(3-2*t);};
export function snowSeen(ndsi,ndvi,scene,light){
  if(CLOUDED.has(scene))return -1;
  if(light<.11){if(scene===WATER)return 0;if(ndsi>.15)return -1;}
  // Under trees the snow signal is weaker, so less of it is asked for (after Klein et al. 1998).
  const wood=ease(.2,.5,ndvi);
  return ease(.08-.1*wood,.5-.18*wood,ndsi);
}
/** One year: how much of its window snow lay on each pixel (0–1, -1 where never seen clearly) and the average snow index.
 *  Snow is taken to change evenly between clear looks, and to stay as it was before the first and after the last, so
 *  ground seen by more passes than its neighbour still comes out alike. `looks`: [{at (days), data (RGBA)}], in time
 *  order; may be a generator, so that only one is held decoded. */
export function yearSnow(looks,days,pixels){
  const cover=new Float32Array(pixels),last=new Float32Array(pixels).fill(-1),since=new Float32Array(pixels),index=new Float32Array(pixels),count=new Uint8Array(pixels);
  for(const {at,data:d} of looks)for(let i=0,k=0;i<pixels;i++,k+=4){if(!d[k+3])continue;
    const ndsi=d[k]/127.5-1,c=snowSeen(ndsi,d[k+1]/127.5-1,d[k+2]>>4,(d[k+2]&15)*.02);if(c<0)continue;
    cover[i]+=count[i]?(last[i]+c)/2*(at-since[i]):c*at;last[i]=c;since[i]=at;index[i]+=ndsi;count[i]++;}
  for(let i=0;i<pixels;i++)if(count[i]){cover[i]=(cover[i]+last[i]*(days-since[i]))/days;index[i]/=count[i];}else cover[i]=-1;
  return {cover,index};
}
/** Up to three years → RGB: usual snow cover (the middle year), how many years were seen (85 each), and the snow index's
 *  middle value (deep, unbroken snow is high). Snow there on few days is not usual, on most days it is. Null when no
 *  pixel was seen. */
export function combineYears(years,pixels){
  const out=Buffer.alloc(pixels*3);let any=false;const cover=[0,0,0],index=[0,0,0];
  const middle=(a,n)=>n===1?a[0]:n===2?(a[0]+a[1])/2:Math.max(Math.min(a[0],a[1]),Math.min(Math.max(a[0],a[1]),a[2]));
  for(let i=0;i<pixels;i++){let n=0;
    for(const y of years)if(y.cover[i]>=0){cover[n]=y.cover[i];index[n++]=y.index[i];}
    if(!n)continue;any=true;
    out[i*3]=Math.round(ease(.2,.8,middle(cover,n))*255);out[i*3+1]=n*85;out[i*3+2]=Math.round((middle(index,n)+1)*127.5);
  }
  return any?out:null;
}
/** A block's pixels made `f` times coarser: each new pixel is the average of the ground that was seen, and counts as seen
 *  when at least half of it was. */
export function shrink(d,width,f){
  if(f===1)return d;const n=width/f,out=Buffer.alloc(n*n*3);
  for(let y=0;y<n;y++)for(let x=0;x<n;x++){let seen=0,a=0,b=0,c=0;
    for(let j=0;j<f;j++)for(let i=0;i<f;i++){const k=((y*f+j)*width+x*f+i)*3;if(d[k+1]){seen++;a+=d[k];b+=d[k+1];c+=d[k+2];}}
    if(seen*2<f*f)continue;const o=(y*n+x)*3;out[o]=Math.round(a/seen);out[o+1]=Math.max(1,Math.round(b/seen));out[o+2]=Math.round(c/seen);}
  return out;
}
/** Cuts a combined block (1024 px and `edge` px of its neighbours all round) into 260 px map tiles, for each of
 *  `levels` (0: 4 × 4 tiles at full detail, 1: 2 × 2, 2: one): [{level, x, y, bytes}], bytes null where nothing was seen. */
export function cutBlock(data,edge,levels){
  const width=1024+2*edge,out=[];
  for(const level of levels){const f=2**level,small=shrink(data,width,f),w=width/f,g=edge/f,count=4/f;
    for(let ty=0;ty<count;ty++)for(let tx=0;tx<count;tx++){
      const tile=Buffer.alloc(260*260*3);let seen=false;
      for(let y=0;y<260;y++){const from=((g+ty*256-2+y)*w+g+tx*256-2)*3;small.copy(tile,y*780,from,from+780);}
      for(let i=1;i<tile.length;i+=3)if(tile[i]){seen=true;break;}
      out.push({level,x:tx,y:ty,bytes:seen?PNG.sync.write({width:260,height:260,data:tile},{colorType:2,inputColorType:2,inputHasAlpha:false,deflateLevel:5,filterType:2}):null});}}
  return out;
}

parentPort?.on('message',({id,years,edge,levels})=>{
  try{
    const width=1024+2*edge,pixels=width*width;
    function* decoded(looks){for(const {at,bytes} of looks)if(bytes){const p=PNG.sync.read(Buffer.from(bytes));if(p.width!==width||p.height!==width)throw Error('Unexpected snow tile size.');yield {at,data:p.data};}}
    parentPort.postMessage({id,tiles:cutBlock(combineYears(years.map(y=>yearSnow(decoded(y.looks),y.days,pixels)),pixels)||Buffer.alloc(pixels*3),edge,levels)});
  }catch(e){parentPort.postMessage({id,error:e.message});}
});
