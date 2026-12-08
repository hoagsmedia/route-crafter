// Live position against a planned route. Pure maths (no DOM, relative imports) so Node tests can run it.
import {distance} from './geo.js';
const M=6371000*Math.PI/180;
// Signed longitude difference in (-180, 180], so segments and fixes across the antimeridian project correctly.
const dLng=(a,b)=>{const x=((a-b)%360+540)%360-180;return x===-180?180:x;};
// Order-sensitive hash of the coordinates: a save that returns the same geometry in a new array keeps progress.
export function geometryKey(points){let h=points.length>>>0;for(const p of points){h=Math.imul(h^Math.round(p.lat*1e7),16777619)>>>0;h=Math.imul(h^Math.round(p.lng*1e7),16777619)>>>0;}return h;}
// Cumulative metres per vertex, built once per route geometry rather than per GPS fix.
export function routeIndex(points){const n=Math.max(0,points.length-1),cum=new Float64Array(points.length);for(let i=1;i<points.length;i++)cum[i]=cum[i-1]+distance([points[i-1],points[i]]);return {points,key:geometryKey(points),length:points.length,first:points[0],last:points.at(-1),cum,total:cum[n]||0,d:new Float64Array(n),t:new Float64Array(n)};}
// Cheap per-fix check that the array is the one indexed and was not reversed or trimmed in place.
export const sameRoute=(index,points)=>!!index&&index.points===points&&index.length===points.length&&index.first===points[0]&&index.last===points.at(-1);
function projectSegments({points:p,d,t},fix){
  const n=p.length-1;
  const kx=Math.cos(fix.lat*Math.PI/180)*M;let best=0;
  for(let i=0;i<n;i++){const ax=dLng(p[i].lng,fix.lng)*kx,ay=(p[i].lat-fix.lat)*M,dx=dLng(p[i+1].lng,p[i].lng)*kx,dy=(p[i+1].lat-p[i].lat)*M,l=dx*dx+dy*dy,s=l?Math.max(0,Math.min(1,-(ax*dx+ay*dy)/l)):0;t[i]=s;d[i]=Math.hypot(ax+s*dx,ay+s*dy);if(d[i]<d[best]-1e-7)best=i;}
  return best;
}
// Project the fix onto every segment (local equirectangular metres around the fix, t clamped to the segment),
// so the middle of a long Point-draw leg is on-route. Overlapping legs (out-and-back, lollipop stems) are
// ambiguous, so the match must be reachable from the previous one: its distance along the route may differ from
// the last match by no more than the straight-line movement since that fix plus accuracy and a margin, either way
// (so a short backtrack stays on the outbound leg). Among such segments about as close as the nearest, take the one
// whose along-distance is closest to the last match (forward wins a tie), then the closest of its immediate
// neighbours by more than 1 m. With no previous match (or nothing reachable, e.g. after a GPS gap) the same rule
// runs unconstrained, which prefers the start of the route. offRoute is always the true nearest distance.
// prev is the previous {along, fix} returned by the caller, or null.
export function matchRoute(index,fix,prev=null,accuracy=0){
  const {points:p,cum,d,t}=index,n=p.length-1;if(n<1)return null;
  const best=projectSegments(index,fix);
  const along=i=>cum[i]+t[i]*(cum[i+1]-cum[i]),tol=Math.max(25,accuracy||0),limit=d[best]+tol,from=prev?prev.along:0;
  const reach=prev?distance([prev.fix,fix])+tol+50:Infinity;
  const anchor=window=>{let a=-1,score=Infinity;for(let i=0;i<n;i++){if(d[i]>limit)continue;const delta=along(i)-from;if(Math.abs(delta)>window)continue;const s=Math.abs(delta)-(delta>0?1e-6:0);if(s<score){score=s;a=i;}}return a;};
  let pick=anchor(reach);if(pick<0)pick=anchor(Infinity);if(pick<0)pick=best;
  const base=along(pick);for(let i=0;i<n;i++)if(d[i]<=limit&&Math.abs(along(i)-base)<=2*tol&&d[i]<d[pick]-1)pick=i;
  const a=along(pick);return {segment:pick,along:a,offRoute:d[best],remaining:Math.max(0,index.total-a)};
}

// The phone namespaces shared routes by owner when it caches them.
export const nativeRouteId=route=>route?.sharedBy?`shared-${route.sharedBy}-${route.id}`:route?.id;

// Index only the way home. The unwalked part can overlap the return, especially on a planned out-and-back.
export function returnLegIndex(index,turn,previous=null){
  if(index.length<2)return null;
  // The fraction survives a reload. Older turns can still use the last match on the planned route.
  const hint=Number.isFinite(turn.fraction)?{along:turn.fraction*index.total,fix:turn}:previous;
  const i=hint?matchRoute(index,turn,hint).segment:projectSegments(index,turn);
  const a=index.points[i],b=index.points[i+1],t=index.t[i];
  const tip={lat:a.lat+(b.lat-a.lat)*t,lng:dLng(a.lng+dLng(b.lng,a.lng)*t,0)};
  return routeIndex([tip,...index.points.slice(0,i+1).reverse()]);
}
