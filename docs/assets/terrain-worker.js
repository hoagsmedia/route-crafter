// All tiles in a scene use the main tile's horizontal scale and elevation datum.
// With stages, each vertex also gets a coarse surface (the same grid averaged down) and the moment its tile sharpens.
function mesh(tile, main, exaggeration, parent, stages) {
  const n = tile.G;
  const scale = tile.half / main.half;
  const dx = (tile.clon - main.clon) * 111.32 * Math.cos(main.clat * Math.PI / 180) / main.half;
  const dz = (main.clat - tile.clat) * 111.32 / main.half;
  const metres = main.half * 1000 / exaggeration;
  const step = scale * 2 / (n - 1);
  const raw = atob(tile.dem);
  let heights = new Float32Array(n * n), scratch = new Float32Array(n * n);
  for (let i = 0; i < heights.length; i++) {
    const h = raw.charCodeAt(i * 2) | raw.charCodeAt(i * 2 + 1) << 8;
    heights[i] = .05 + (tile.lo - main.lo + h / 65535 * (tile.hi - tile.lo)) / metres;
  }
  // One light pass takes the stair-steps out of the source data and keeps the ridges crisp.
  for (let pass = 0; pass < 1; pass++) {
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      let sum = 0, count = 0;
      for (let y = Math.max(0,j-1); y <= Math.min(n-1,j+1); y++)
        for (let x = Math.max(0,i-1); x <= Math.min(n-1,i+1); x++) { sum += heights[y*n+x]; count++; }
      scratch[j*n+i] = sum / count;
    }
    [heights,scratch] = [scratch,heights];
  }
  // Match the parent triangles along the inset boundary, including their diagonals.
  if (parent) {
    const last=main.G-1;
    for(let j=0;j<n;j++)for(let i=0;i<n;i++){
      const edge=Math.min(i,j,n-1-i,n-1-j)/(n-1);
      if(edge>=.12)continue;
      const x=(dx+scale*(2*i/(n-1)-1)+1)*last/2;
      const z=(dz+scale*(2*j/(n-1)-1)+1)*last/2;
      const ix=Math.floor(x),iz=Math.floor(z),a=(iz*main.G+ix)*8+1;
      const fx=x-ix,fz=z-iz,v=parent.vertices;
      const A=v[a],B=v[a+8],C=v[a+main.G*8],D=v[a+(main.G+1)*8];
      const coarse=fx+fz<=1?A+(B-A)*fx+(C-A)*fz:D+(C-D)*(1-fx)+(B-D)*(1-fz);
      const t=edge/.12;
      heights[j*n+i]=coarse+(heights[j*n+i]-coarse)*t*t*(3-2*t);
    }
  }
  let coarse = null, order = null;
  if (stages) {
    const m = 15, cell = (n - 1) / (m - 1), low = new Float32Array(m * m);
    for (let b = 0; b < m; b++) for (let a = 0; a < m; a++) {
      let sum = 0, count = 0;
      for (let j = Math.max(0, Math.round((b - .5) * cell)); j <= Math.min(n - 1, Math.round((b + .5) * cell)); j++)
        for (let i = Math.max(0, Math.round((a - .5) * cell)); i <= Math.min(n - 1, Math.round((a + .5) * cell)); i++) { sum += heights[j*n+i]; count++; }
      low[b*m+a] = sum / count;
    }
    coarse = new Float32Array(n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const x = Math.min(m - 1.0001, i / cell), y = Math.min(m - 1.0001, j / cell);
      const a = Math.floor(x), b = Math.floor(y), k = b*m+a, f = x - a, g = y - b;
      coarse[j*n+i] = (1-g)*(low[k]*(1-f)+low[k+1]*f) + g*(low[k+m]*(1-f)+low[k+m+1]*f);
    }
    // Sharpening order: tiles nearest the camera (east) first, with some shuffle. Fixed seed, so every visit matches.
    const T = 5; let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const tiles = new Float32Array(T * T);
    for (let b = 0; b < T; b++) for (let a = 0; a < T; a++) tiles[b*T+a] = .55 * (1 - a / (T - 1)) + .45 * random();
    order = (i, j) => tiles[Math.min(T-1, Math.floor(j/n*T))*T + Math.min(T-1, Math.floor(i/n*T))];
  }
  const extra = stages ? new Float32Array((n*n + 8*n)*4) : null;
  const vertices = new Float32Array((n*n + 8*n)*8);
  const indices = new Uint16Array(((n-1)**2 + 4*(n-1))*6);
  let v = 0, k = 0;
  function vertex(i,j,h,nx,ny,nz) {
    const u=i/(n-1), t=j/(n-1);
    vertices.set([dx+(2*u-1)*scale,h,dz+(2*t-1)*scale,nx,ny,nz,u,t],v);
    if (extra) {
      const a=j*n+i, wall=ny===0;
      extra.set([h===0?0:coarse[a], wall?nx:coarse[j*n+Math.max(0,i-1)]-coarse[j*n+Math.min(n-1,i+1)],
        wall?nz:coarse[Math.max(0,j-1)*n+i]-coarse[Math.min(n-1,j+1)*n+i], order(i,j)],v/2);
    }
    v+=8;
  }
  function quad(a,b,c,d) { indices.set([a,c,b,b,c,d],k); k+=6; }
  for (let j=0;j<n;j++) for (let i=0;i<n;i++) {
    const a=j*n+i;
    vertex(i,j,heights[a],heights[j*n+Math.max(0,i-1)]-heights[j*n+Math.min(n-1,i+1)],2*step,
      heights[Math.max(0,j-1)*n+i]-heights[Math.min(n-1,j+1)*n+i]);
    if(i<n-1 && j<n-1) quad(a,a+1,a+n,a+n+1);
  }
  const surfaceCount=k;
  for(const [ix,iz,sx,sz,nx,nz] of [[0,0,1,0,0,-1],[0,n-1,1,0,0,1],[0,0,0,1,-1,0],[n-1,0,0,1,1,0]]) {
    for(let a=0;a<n;a++) {
      const i=ix+a*sx,j=iz+a*sz,b=v/8;
      vertex(i,j,heights[j*n+i],nx,0,nz);
      vertex(i,j,0,nx,0,nz);
      if(a<n-1) quad(b,b+2,b+1,b+3);
    }
  }
  function sample(x,z) {
    const u=Math.min(n-1.0001,Math.max(0,(x+1)*(n-1)/2)),t=Math.min(n-1.0001,Math.max(0,(z+1)*(n-1)/2));
    const i=Math.floor(u),j=Math.floor(t),a=j*n+i,f=u-i,g=t-j;
    return (1-g)*(heights[a]*(1-f)+heights[a+1]*f)+g*(heights[a+n]*(1-f)+heights[a+n+1]*f);
  }
  const trail=tile.trail.map(([x,z,h],i,points)=>{
    if(h===undefined) {
      const neighbors=points.slice(Math.max(0,i-3),i+4);
      x=neighbors.reduce((sum,p)=>sum+p[0],0)/neighbors.length;
      z=neighbors.reduce((sum,p)=>sum+p[1],0)/neighbors.length;
    }
    const y=sample(x,z);
    return [dx+x*scale,y+.0035*scale,dz+z*scale,h??(main.lo+(y-.05)*metres),0];
  });
  for(let i=1;i<trail.length;i++) {
    const a=trail[i-1],b=trail[i];
    b[4]=a[4]+Math.hypot(b[0]-a[0],b[2]-a[2])*main.half*1000;
  }
  const length=trail.at(-1)[4];
  // Duplicate each centerline vertex once. The vertex shader extrudes it in screen pixels.
  const strip=new Float32Array(trail.length*2*8);
  trail.forEach((p,i)=>{
    p[4]/=length;
    const a=trail[Math.max(0,i-1)],b=trail[Math.min(i+1,trail.length-1)];
    for(let side=0;side<2;side++)
      strip.set([p[0],p[1],p[2],b[0]-a[0],b[1]-a[1],b[2]-a[2],p[4],2*side-1],(2*i+side)*8);
  });
  return {vertices,indices,surfaceCount,strip,trail,length,dx,dz,scale,metres,base:main.lo,wp:tile.wp,...(stages?{extra,heights,size:n}:{})};
}

self.onmessage=async ({data:request})=>{
  try {
    const name=request.name||request,stages=!!request.stages;
    const response=await fetch('./'+name+'.json');
    if(!response.ok) throw Error(response.statusText);
    const data=await response.json(),main=data.main||data;
    if(name==='gorgonio') Object.assign(main,{half:5.4,clat:0,clon:0});
    const exaggeration=name==='gorgonio'?1.8:1.4;
    const tiles=[mesh(main,main,exaggeration,null,stages)];
    if(data.detail)tiles.push(mesh(data.detail,main,exaggeration,tiles[0]));
    self.postMessage({tiles},tiles.flatMap(t=>[t.vertices.buffer,t.indices.buffer,t.strip.buffer,...(t.extra?[t.extra.buffer,t.heights.buffer]:[])]));
  } catch(error) { self.postMessage({error:String(error)}); }
};
