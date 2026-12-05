// A magnifier for placing points with a finger, which hides the very spot it touches: a glass capsule (like iOS's text
// loupe) just above the finger showing the map there at 2×, with the point's dot on the exact spot and crosshair ticks
// around it. `dots()` gives the drawing's points (DOM markers are not part of the map picture), drawn so neighbouring
// points stay visible in the lens.
const glassCache=new Map();
export function loupe(ml,dots=()=>[]){
  const source=ml.getCanvas(),W=150,H=100,zoom=2,dpr=Math.min(3,devicePixelRatio||1),cw=W*dpr,ch=H*dpr,cx=cw/2,cy=ch/2;
  const el=document.createElement('canvas');el.className='map-loupe';el.hidden=true;el.width=cw;el.height=ch;el.style.width=W+'px';el.style.height=H+'px';ml.getContainer().append(el);
  const ctx=el.getContext('2d');let at=null,dragged=null;
  // Points are drawn like the map's own point dots (pine fill, pale ring; night mode's colours too), read from a hidden one.
  const sample=document.createElement('span');sample.className='route-point';sample.style.cssText='position:absolute;visibility:hidden';ml.getContainer().append(sample);
  const dot=(x,y,ring,fill)=>{ctx.save();ctx.shadowColor='#0005';ctx.shadowBlur=5*dpr;ctx.shadowOffsetY=dpr;ctx.beginPath();ctx.arc(x,y,9*dpr,0,7);ctx.fillStyle=ring;ctx.fill();ctx.restore();
    ctx.beginPath();ctx.arc(x,y,6*dpr,0,7);ctx.fillStyle=fill;ctx.fill();};
  const capsule=(ctx,i=0)=>ctx.roundRect(i,i,cw-2*i,ch-2*i,(ch-2*i)/2);
  const size=`${cw}x${ch}@${dpr}`;let glass=glassCache.get(size);
  if(!glass){glass=document.createElement('canvas');glass.width=cw;glass.height=ch;
    const ctx=glass.getContext('2d');ctx.save();ctx.beginPath();capsule(ctx);ctx.clip();
    // Depth: a soft inner shadow around the rim (a stroke just outside the lens casts its shadow inward).
    ctx.save();ctx.shadowColor='rgba(10,25,20,.38)';ctx.shadowBlur=12*dpr;ctx.lineWidth=12*dpr;ctx.strokeStyle='#000';ctx.beginPath();capsule(ctx,-6*dpr);ctx.stroke();ctx.restore();
    // Light: a bright top edge fading down the sides, and a faint red/blue fringe like real glass.
    const rim=ctx.createLinearGradient(0,0,0,ch);rim.addColorStop(0,'rgba(255,255,255,.95)');rim.addColorStop(.45,'rgba(255,255,255,.25)');rim.addColorStop(1,'rgba(255,255,255,.55)');
    ctx.lineWidth=1.6*dpr;ctx.strokeStyle=rim;ctx.beginPath();capsule(ctx,1*dpr);ctx.stroke();
    for(const [dx,c] of [[-.6*dpr,'rgba(255,90,70,.16)'],[.6*dpr,'rgba(70,140,255,.16)']]){ctx.save();ctx.translate(dx,0);ctx.lineWidth=dpr;ctx.strokeStyle=c;ctx.beginPath();capsule(ctx,2.2*dpr);ctx.stroke();ctx.restore();}
    const sheen=ctx.createLinearGradient(0,0,0,ch*.4);sheen.addColorStop(0,'rgba(255,255,255,.28)');sheen.addColorStop(1,'rgba(255,255,255,0)');ctx.fillStyle=sheen;ctx.beginPath();ctx.roundRect(10*dpr,2*dpr,cw-20*dpr,ch*.36,ch*.18);ctx.fill();
    ctx.restore();
    ctx.lineWidth=1.5*dpr;ctx.strokeStyle='#173e36';ctx.beginPath();for(const [a,b] of [[-1,0],[1,0],[0,-1],[0,1]]){ctx.moveTo(cx+a*12*dpr,cy+b*12*dpr);ctx.lineTo(cx+a*24*dpr,cy+b*24*dpr);}ctx.stroke();
    glassCache.set(size,glass);}
  // The map around the finger at magnification z, filling the lens.
  const view=z=>{const s=source.width/source.clientWidth,rw=W/z/2,rh=H/z/2;ctx.drawImage(source,(at.x-rw)*s,(at.y-rh)*s,2*rw*s,2*rh*s,0,0,cw,ch);};
  // A WebGL canvas can only be copied while its frame is fresh, so the lens is drawn in MapLibre's render event.
  ml.on('render',()=>{if(!at)return;const k=zoom*dpr,reach=(cy+20*dpr)**2,{borderTopColor:ring,backgroundColor:fill}=getComputedStyle(sample);
    ctx.clearRect(0,0,cw,ch);ctx.save();ctx.beginPath();capsule(ctx);ctx.clip();ctx.fillStyle='#eef1ea';ctx.fillRect(0,0,cw,ch);view(zoom);
    // Glass bends light at its rim: a thin outer band shows the map magnified a little more.
    ctx.save();ctx.beginPath();capsule(ctx);capsule(ctx,7*dpr);ctx.clip('evenodd');view(zoom*1.22);ctx.restore();
    for(const p of dots()){if(p===dragged)continue;const q=ml.project(p),x=cx+(q.x-at.x)*k,y=cy+(q.y-at.y)*k;
      // Distance from the capsule’s middle segment, with room for the dot and its shadow.
      if(Math.max(0,Math.abs(x-cx)-(cx-cy))**2+(y-cy)**2>reach||Math.hypot(x-cx,y-cy)<3*dpr)continue;dot(x,y,ring,fill);}
    ctx.restore();ctx.drawImage(glass,0,0);dot(cx,cy,ring,fill);});
  return {
    show(p,exclude=null){at=p;dragged=exclude;const w=source.clientWidth,gap=34;
      // Just above the finger; near the top edge it moves beside the finger instead, away from the nearer side.
      let x=p.x-W/2,y=p.y-H-gap;if(y<8){y=Math.max(8,p.y-H/2);x=p.x>w/2?p.x-W-gap:p.x+gap;}
      el.style.transform=`translate(${Math.round(Math.max(4,Math.min(w-W-4,x)))}px,${Math.round(y)}px)`;el.hidden=false;ml.triggerRepaint();},
    hide(){at=dragged=null;el.hidden=true;}};
}
