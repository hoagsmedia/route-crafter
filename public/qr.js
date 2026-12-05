// QR codes for group-hike join links: byte mode, error correction level M, versions 1–10 (up to 213 bytes). A small,
// self-contained encoder after Project Nayuki's reference design; shared with Node tests.
const ECC=[0,10,16,26,18,24,16,18,22,22,26],BLOCKS=[0,1,1,1,2,2,4,4,4,5,5];
export const MAX_VERSION=10;
// Modules left for data and error correction once the fixed patterns are drawn.
function rawModules(v){let r=(16*v+128)*v+64;if(v>=2){const n=Math.floor(v/7)+2;r-=(25*n-10)*n-55;if(v>=7)r-=36;}return r;}
const dataCodewords=v=>Math.floor(rawModules(v)/8)-ECC[v]*BLOCKS[v];
// Reed–Solomon over GF(256), polynomial 0x11D.
function mul(x,y){let z=0;for(let i=7;i>=0;i--){z=(z<<1)^((z>>>7)*0x11d);z^=((y>>>i)&1)*x;}return z&255;}
export function rsDivisor(degree){const r=new Array(degree).fill(0);r[degree-1]=1;let root=1;
  for(let i=0;i<degree;i++){for(let j=0;j<degree;j++){r[j]=mul(r[j],root);if(j+1<degree)r[j]^=r[j+1];}root=mul(root,2);}return r;}
export function rsRemainder(data,divisor){const r=divisor.map(()=>0);
  for(const b of data){const f=b^r.shift();r.push(0);divisor.forEach((c,i)=>{r[i]^=mul(c,f);});}return r;}
export function alignment(v){if(v===1)return [];const n=Math.floor(v/7)+2,size=v*4+17,step=Math.ceil((v*4+4)/(n*2-2))*2,out=[6];
  for(let pos=size-7;out.length<n;pos-=step)out.splice(1,0,pos);return out;}
const bit=(x,i)=>((x>>>i)&1)!==0;
export const formatBits=mask=>{const data=mask;let rem=data;for(let i=0;i<10;i++)rem=(rem<<1)^((rem>>>9)*0x537);return ((data<<10)|rem)^0x5412;};// M is 00
const MASKS=[(x,y)=>(x+y)%2===0,(x,y)=>y%2===0,x=>x%3===0,(x,y)=>(x+y)%3===0,(x,y)=>(Math.floor(x/3)+Math.floor(y/2))%2===0,
  (x,y)=>x*y%2+x*y%3===0,(x,y)=>(x*y%2+x*y%3)%2===0,(x,y)=>((x+y)%2+x*y%3)%2===0];
export const maskAt=(mask,x,y)=>MASKS[mask](x,y);

/** The data and error-correction codewords, interleaved, for `text` (UTF-8). */
export function qrCodewords(text){
  const bytes=[...new TextEncoder().encode(String(text))];let v=1;
  for(;v<=MAX_VERSION;v++)if(4+(v<10?8:16)+bytes.length*8<=dataCodewords(v)*8)break;
  if(v>MAX_VERSION)throw Error('Too long for a QR code.');
  const cap=dataCodewords(v)*8,bits=[],put=(val,n)=>{for(let i=n-1;i>=0;i--)bits.push((val>>>i)&1);};
  put(4,4);put(bytes.length,v<10?8:16);for(const b of bytes)put(b,8);
  put(0,Math.min(4,cap-bits.length));put(0,(8-bits.length%8)%8);
  for(let pad=0xec;bits.length<cap;pad^=0xec^0x11)put(pad,8);
  const data=[];for(let i=0;i<bits.length;i+=8)data.push(bits.slice(i,i+8).reduce((a,b)=>a<<1|b,0));
  const nb=BLOCKS[v],ec=ECC[v],raw=Math.floor(rawModules(v)/8),short=nb-raw%nb,shortLen=Math.floor(raw/nb),div=rsDivisor(ec),blocks=[];
  for(let i=0,k=0;i<nb;i++){const dat=data.slice(k,k+shortLen-ec+(i<short?0:1));k+=dat.length;const r=rsRemainder(dat,div);if(i<short)dat.push(0);blocks.push(dat.concat(r));}
  const out=[];for(let i=0;i<blocks[0].length;i++)blocks.forEach((b,j)=>{if(i!==shortLen-ec||j>=short)out.push(b[i]);});
  return {version:v,data,codewords:out,blocks:nb,ecc:ec};
}

/** Which modules belong to the fixed patterns (finders, timing, alignment, format and version areas). */
export function functionModules(v){
  const size=v*4+17,f=Array.from({length:size},()=>new Array(size).fill(false)),mark=(x,y)=>{if(x>=0&&y>=0&&x<size&&y<size)f[y][x]=true;};
  for(let i=0;i<size;i++){mark(6,i);mark(i,6);}
  for(const [cx,cy] of [[3,3],[size-4,3],[3,size-4]])for(let dy=-4;dy<=4;dy++)for(let dx=-4;dx<=4;dx++)mark(cx+dx,cy+dy);
  const al=alignment(v),n=al.length;
  for(let i=0;i<n;i++)for(let j=0;j<n;j++){if((i===0&&j===0)||(i===0&&j===n-1)||(i===n-1&&j===0))continue;for(let dy=-2;dy<=2;dy++)for(let dx=-2;dx<=2;dx++)mark(al[i]+dx,al[j]+dy);}
  for(let i=0;i<9;i++){mark(8,i);mark(i,8);}for(let i=0;i<8;i++){mark(size-1-i,8);mark(8,size-1-i);}
  if(v>=7)for(let i=0;i<18;i++){mark(size-11+i%3,Math.floor(i/3));mark(Math.floor(i/3),size-11+i%3);}
  return f;
}
// The order data modules are filled in: two-column zigzag from the bottom right, skipping the vertical timing line.
export function dataOrder(v,isFunction=functionModules(v)){const size=v*4+17,out=[];
  for(let right=size-1;right>=1;right-=2){if(right===6)right=5;
    for(let vert=0;vert<size;vert++)for(let j=0;j<2;j++){const x=right-j,y=((right+1)&2)===0?size-1-vert:vert;if(!isFunction[y][x])out.push([x,y]);}}
  return out;}

function penalty(m){const size=m.length;let p=0;
  const lines=[...m,...m[0].map((_,x)=>m.map(r=>r[x]))];
  for(const line of lines){let run=1;for(let i=1;i<=size;i++){if(i<size&&line[i]===line[i-1])run++;else{if(run>=5)p+=run-2;run=1;}}
    const s=line.map(c=>c?'1':'0').join('');for(const pat of ['10111010000','00001011101'])for(let i=s.indexOf(pat);i>=0;i=s.indexOf(pat,i+1))p+=40;}
  for(let y=0;y<size-1;y++)for(let x=0;x<size-1;x++){const c=m[y][x];if(c===m[y][x+1]&&c===m[y+1][x]&&c===m[y+1][x+1])p+=3;}
  const dark=m.flat().filter(Boolean).length,total=size*size;p+=(Math.ceil(Math.abs(dark*20-total*10)/total)-1)*10;
  return p;}

/** The QR code for `text` as rows of booleans (true = dark), quiet zone not included. */
export function qrMatrix(text){
  const {version:v,codewords}=qrCodewords(text),size=v*4+17,isF=functionModules(v),base=Array.from({length:size},()=>new Array(size).fill(false));
  const set=(x,y,on)=>{base[y][x]=on;};
  for(let i=0;i<size;i++){set(6,i,i%2===0);set(i,6,i%2===0);}
  for(const [cx,cy] of [[3,3],[size-4,3],[3,size-4]])for(let dy=-4;dy<=4;dy++)for(let dx=-4;dx<=4;dx++){const x=cx+dx,y=cy+dy,d=Math.max(Math.abs(dx),Math.abs(dy));if(x>=0&&y>=0&&x<size&&y<size)set(x,y,d!==2&&d!==4);}
  const al=alignment(v),n=al.length;
  for(let i=0;i<n;i++)for(let j=0;j<n;j++){if((i===0&&j===0)||(i===0&&j===n-1)||(i===n-1&&j===0))continue;for(let dy=-2;dy<=2;dy++)for(let dx=-2;dx<=2;dx++)set(al[i]+dx,al[j]+dy,Math.max(Math.abs(dx),Math.abs(dy))!==1);}
  if(v>=7){let rem=v;for(let i=0;i<12;i++)rem=(rem<<1)^((rem>>>11)*0x1f25);const bits=(v<<12)|rem;
    for(let i=0;i<18;i++){const on=bit(bits,i),a=size-11+i%3,b=Math.floor(i/3);set(a,b,on);set(b,a,on);}}
  const order=dataOrder(v,isF);order.forEach(([x,y],i)=>{if(i<codewords.length*8)set(x,y,bit(codewords[i>>>3],7-(i&7)));});
  let best=null,bestScore=Infinity;
  for(let mask=0;mask<8;mask++){const m=base.map(r=>r.slice());
    for(let y=0;y<size;y++)for(let x=0;x<size;x++)if(!isF[y][x]&&MASKS[mask](x,y))m[y][x]=!m[y][x];
    const bits=formatBits(mask),f=(x,y,i)=>{m[y][x]=bit(bits,i);};
    for(let i=0;i<=5;i++)f(8,i,i);f(8,7,6);f(8,8,7);f(7,8,8);for(let i=9;i<15;i++)f(14-i,8,i);
    for(let i=0;i<8;i++)f(size-1-i,8,i);for(let i=8;i<15;i++)f(8,size-15+i,i);m[size-8][8]=true;
    const score=penalty(m);if(score<bestScore){bestScore=score;best=m;}}
  return best;
}

/** An SVG of the code (with a 4-module quiet zone), dark modules in `color` on `background`. */
export function qrSVG(text,{color='#000',background='#fff'}={}){
  const m=qrMatrix(text),n=m.length+8;let d='';
  m.forEach((row,y)=>row.forEach((on,x)=>{if(on)d+=`M${x+4} ${y+4}h1v1h-1z`;}));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges" role="img"><rect width="${n}" height="${n}" fill="${background}"/><path d="${d}" fill="${color}"/></svg>`;
}
