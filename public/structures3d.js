// 3D buildings, bridges, tunnels and close-up roads for the 3D view, from the server's OpenStreetMap tiles.
// Buildings: extruded to their mapped height (OSM height or levels), else one to two storeys.
// Bridges: the lidar ground has no decks (they are removed), so a road over a valley would sag into it. Each bridge is
//   rebuilt as a raised deck: a straight line between the ground at its two ends, cut into short pieces, each extruded
//   at that height above the ground beneath it, with low side walls and piers down to the ground (carve.js lowers the
//   ground under it). Routes and tracks that cross a deck are drawn on top of it. Tunnels: the road is hidden (it is
//   underground) and its two ends get dark portal arches.
// Close up, roads are drawn at their real width as asphalt with edge and lane lines.
// The deck is a 1.2 m slab whose top meets the road at both ends (a hair above it, so the two do not flicker).
import {carveInset,offLine,beside,OVER,SHORT,deckLevel,unwrapLine,eligibleBridge} from './carve.js';
const DECK=1.2,FLUSH=.06,STEP=8,WALL=.1,PIER_EVERY=30,PIERS_FROM=SHORT;
// The pale edge along each side of a deck, in metres from its middle: out to the same width as the painted road's edge
// line, so the deck carries the road on at its full width.
const EDGE=.6,FASCIA=half=>[half+EDGE,half-.1];
// A low parapet along each edge of a deck (a thin pale line from afar, as a bridge's railing reads), RAIL metres high.
const RAIL=.95,PARAPET=half=>[half+EDGE,half+EDGE-.14];
// A short bridge's deck runs OVER metres onto the road at each end, like a bridge's approach slabs: its shapes are stood
// on the road there (firm, level ground at every level of detail), not on the narrow bank beside the cut.
// A one-way main road is one side of a divided road (12 m); a two-way one is usually a two-lane road (7 m). Generous
// widths spill off the road's cut onto the bank above it in 3D, so these lean narrow.
const ROAD_W={highway:16,major_road:12,minor_road:6,other:5,path:3},LINK_W=7,TWO_WAY_MAJOR_W=7;
const HALF=p=>(p.is_link?LINK_W:p.kind==='minor_road'&&p.kind_detail==='service'?4:p.kind==='major_road'&&p.oneway!=='yes'?TWO_WAY_MAJOR_W:ROAD_W[p.kind]||6)/2;
// Extrusion lighting lifts the top faces, especially at night. Deck and median
// materials are darker than their corresponding paint on the approaches.
const COLOURS={light:{deck:'#a2a6aa',wall:'#e3e6e8',rail:'#eef0f1',railPanel:'#68737c',median:'#767d80',medianDeck:'#697073',shadow:'#333b45',pier:'#c4c6c1',asphalt:'#a9adb1',edge:'#f7f7f4',shoulder:'#2a302c38',dirt:'#d6c29a',verge:'#bfa878',lane:'#ffffff',centre:'#f2c94c',portal:'#3b3f3c'},
  dark:{deck:'#1d2023',wall:'#5d6873',rail:'#abb7c0',railPanel:'#343e48',median:'#242a30',medianDeck:'#12171c',shadow:'#10151b',pier:'#4b5156',asphalt:'#33373b',edge:'#8b9095',shoulder:'#00000059',dirt:'#51483a',verge:'#3d362b',lane:'#d9dcdf',centre:'#d9b24a',portal:'#0c0e0d'}};

export function buildingLayer(dark){
  return {id:'buildings-3d',type:'fill-extrusion',source:'protomaps','source-layer':'buildings',minzoom:14,
    filter:['in',['get','kind'],['literal',['building','building_part']]],
    paint:{'fill-extrusion-color':dark?'#3a4440':'#e6e2d8','fill-extrusion-opacity':.92,
      'fill-extrusion-height':['coalesce',['get','height'],['*',['coalesce',['get','levels'],['get','building:levels'],1.5],3.2],5],
      'fill-extrusion-base':['coalesce',['get','min_height'],0],'fill-extrusion-vertical-gradient':true}};
}

// Close-up roads (from MapLibre zoom 15): real width in metres, asphalt with light edges, dashed lanes on highways and a
// yellow centre line on main roads, as Apple Maps draws them. The basemap's own road lines stop there. Bridges are left
// out of every layer here: a road is painted up to the bridge, ends square, and the raised deck carries it on from there.
// One set of layers per road width, each a plain function of zoom. A width that also depends on the road ("12 m if
// main, 8 m if local") is worked out by MapLibre at the zoom of the map tile it is drawn from, not the zoom on screen;
// tilted, near tiles are finer than the screen's zoom, and such roads came out two to four times too wide, spilling
// round the decks and down into the cuts under them.
// Unpaved roads: the map tiles carry no surface, so service roads (fire roads, utility and ranch roads, driveways) and
// tracks are taken to be dirt: narrower, earth-coloured, a soft verge for an edge and no lines.
const KIND=['get','kind'],ONEWAY=['==',['get','oneway'],'yes'],SERVICE=['==',['get','kind_detail'],'service'],TRACK=['==',['get','kind_detail'],'track'];
const DIRT_W=4,VERGE=.3;
const CLASSES=[{id:'dirt',w:DIRT_W,dirt:true,is:['any',['all',['==',KIND,'minor_road'],SERVICE],TRACK]},{id:'minor',w:ROAD_W.minor_road,is:['all',['==',KIND,'minor_road'],['!',SERVICE]],centre:true},
  {id:'link',w:LINK_W,is:['in',KIND,['literal',['highway','major_road','minor_road']]]},{id:'major',w:TWO_WAY_MAJOR_W,is:['all',['==',KIND,'major_road'],['!',ONEWAY]],centre:true},{id:'major-oneway',w:ROAD_W.major_road,is:['all',['==',KIND,'major_road'],ONEWAY],lanes:true},{id:'highway',w:ROAD_W.highway,is:['==',KIND,'highway'],centre:true,lanes:true}];
// Which of those a road is, from its tile properties (the same sorting as the layers' filters).
const classOf=p=>p.kind_detail==='track'||(p.kind==='minor_road'&&p.kind_detail==='service'&&!p.is_link)?'dirt':!['highway','major_road','minor_road'].includes(p.kind)?null:p.is_link?'link':p.kind==='minor_road'?'minor':p.kind==='major_road'?(p.oneway==='yes'?'major-oneway':'major'):'highway';
// The same lines for one road on a bridge deck, from its tile properties.
const markingsFor=p=>{if(p.is_link)return [];const main=p.kind==='highway'||p.kind==='major_road',one=p.oneway==='yes';
  if(main&&one)return [{at:-1/6,colour:'lane',dashed:true},{at:1/6,colour:'lane',dashed:true}];
  return main||p.kind==='minor_road'&&p.kind_detail!=='service'?[{at:0,colour:'centre'}]:[];};
function metreWidth(w,lat){
  const scale=512*w/(40075016.7*Math.cos(lat*Math.PI/180));
  return ['interpolate',['exponential',2],['zoom'],15,scale*2**15,22,scale*2**22];
}
export function roadLayers(layers,{dark,lat}){
  const c=COLOURS[dark?'dark':'light'],metres=w=>metreWidth(w,lat);
  const onGround=({id,is})=>['all',['!',['has','is_bridge']],['!',['has','is_tunnel']],id==='link'?['has','is_link']:['!',['has','is_link']],is];
  const out=layers.map(l=>{
    if(l.id==='roads_oneway')return {...l,filter:['all',l.filter||ONEWAY,['!',['has','is_bridge']],['!',['has','is_tunnel']]],
      layout:{...l.layout,'icon-pitch-alignment':'map','icon-rotation-alignment':'map','icon-keep-upright':false}};
    if(l.type!=='line'||!/^roads_(bridges_|highway|major|minor|link)/.test(l.id))return l;
    return {...l,maxzoom:Math.min(l.maxzoom??24,/^roads_bridges_/.test(l.id)?13.5:15)};});
  const line=(id,minzoom,filter,paint,layout)=>({id,type:'line',source:'protomaps','source-layer':'roads',minzoom,filter,...(layout?{layout}:{}),paint});
  // Square ends: the paint stops dead where a bridge starts. A rounded end would reach half the road's width on under
  // the deck, over the edge of the cut and down the bank beside it.
  const square={'line-cap':'butt','line-join':'round'};
  const thin={'line-opacity':.9,'line-width':['interpolate',['exponential',2],['zoom'],16,.8,19,2]},dashed=(w,at)=>({...thin,'line-color':c.lane,'line-offset':metres(w*at),'line-dasharray':[6,14]});
  const close=[
    // Every edge under every road surface, so one road's edge never crosses another's asphalt at a junction.
    // A soft dark shoulder, not a bright edge: on a steep bank the draped edge stretches up the slope, and a light one
    // shows as a ragged white smear.
    ...CLASSES.map(k=>line('roads-3d-edge-'+k.id,15,onGround(k),{'line-color':k.dirt?c.verge:c.shoulder,'line-width':metres(k.w+2*(k.dirt?VERGE:EDGE)),...(k.dirt?{}:{'line-blur':1})},square)),
    ...CLASSES.map(k=>line('roads-3d-'+k.id,15,onGround(k),{'line-color':k.dirt?c.dirt:c.asphalt,'line-width':metres(k.w)},square)),
    // Lane lines: dashed white between the lanes of a divided (one-way) road. Two-way roads get a yellow centre line
    // alone: the tiles carry no lane count, and most two-way main roads (mountain and county roads) have two lanes.
    ...CLASSES.filter(k=>k.lanes).flatMap(k=>[[-1/6,'left'],[1/6,'right']].map(([o,side])=>
      line(`roads-3d-lanes-${side}-${k.id}`,16,['all',onGround(k),ONEWAY],dashed(k.w,o)))),
    line('roads-3d-centre',16,['all',['!',ONEWAY],['any',...CLASSES.filter(k=>k.centre).map(onGround)]],{...thin,'line-color':c.centre})];
  // Over the land and other roads, under trails, labels and everything drawn on top.
  let at=out.findIndex(l=>l.id==='trails-casing');if(at<0)at=out.findIndex(l=>l.type==='symbol');if(at<0)at=out.length;
  out.splice(at,0,...close);return out;
}

const metres=(a,b)=>{const r=Math.PI/180,x=(b[0]-a[0])*r*Math.cos((a[1]+b[1])/2*r),y=(b[1]-a[1])*r;return Math.hypot(x,y)*6371000;};
// A short piece of a line, as a rectangle between `from` and `to` metres to its left (negative: right).
function band(a,b,from,to){const k=111320*Math.cos(a[1]*Math.PI/180),dx=(b[0]-a[0])*k,dy=(b[1]-a[1])*110540,len=Math.hypot(dx,dy)||1,nx=-dy/len,ny=dx/len;
  const off=(p,s)=>[p[0]+s*nx/k,p[1]+s*ny/110540];return [[off(a,from),off(b,from),off(b,to),off(a,to),off(a,from)]];}
const quad=(a,b,half)=>band(a,b,half,-half);
// A whole line as a strip between `from` and `to` metres to its left, carried `ext` metres past both ends.
function ribbon(line,from,to,ext=.4){const k=111320*Math.cos(line[0][1]*Math.PI/180),P=line.map(c=>[(c[0]-line[0][0])*k,(c[1]-line[0][1])*110540]);
  const unit=(a,b)=>{const dx=b[0]-a[0],dy=b[1]-a[1],l=Math.hypot(dx,dy)||1;return [dx/l,dy/l];};
  const dirs=P.map((p,i)=>{const a=unit(P[Math.max(0,i-1)],P[Math.max(1,i)]),b=unit(P[Math.min(P.length-2,i)],P[Math.min(P.length-1,i+1)]),x=a[0]+b[0],y=a[1]+b[1],l=Math.hypot(x,y)||1;return [x/l,y/l];});
  const at=(i,off)=>{const [ux,uy]=dirs[i],e=i===0?-ext:i===P.length-1?ext:0;return [line[0][0]+(P[i][0]+ux*e-uy*off)/k,line[0][1]+(P[i][1]+uy*e+ux*off)/110540];};
  const left=P.map((_,i)=>at(i,from)),right=P.map((_,i)=>at(i,to)).reverse();return [[...left,...right,left[0]]];}
// Where MapLibre stands an extruded piece on the terrain: the plain average of its outline points (not counting the
// closing repeat of the first). Heights are measured from the ground there.
const standOn=rings=>{const p=rings.flatMap(r=>r.slice(0,-1));return [p.reduce((t,c)=>t+c[0],0)/p.length,p.reduce((t,c)=>t+c[1],0)/p.length];};
// The point `m` metres along a→b, past either end when m is outside 0…d.
const along=(a,b,d,m)=>[a[0]+(b[0]-a[0])*m/d,a[1]+(b[1]-a[1])*m/d];
// The point m metres along a line (past its ends when m is outside it).
function pointAt(line,m){let done=0;for(let i=1;i<line.length;i++){const d=metres(line[i-1],line[i]);if(!d)continue;if(m<=done+d||i===line.length-1)return along(line[i-1],line[i],d,m-done);done+=d;}return line[0];}

// The point m metres along a line and `off` metres to its left.
function aside(line,m,off){const P=pointAt(line,m),Q=pointAt(line,m+.5),R0=pointAt(line,m-.5),k=111320*Math.cos(P[1]*Math.PI/180),dx=(Q[0]-R0[0])*k,dy=(Q[1]-R0[1])*110540,l=Math.hypot(dx,dy)||1;
  return [P[0]-dy/l*off/k,P[1]+dx/l*off/110540];}

const linesOf=f=>f.geometry.type==='LineString'?[f.geometry.coordinates]:f.geometry.type==='MultiLineString'?f.geometry.coordinates:[];
// The same road (kind, direction of travel, link or not, bridge or tunnel): tile copies and pieces of one bridge.
const sameRoad=(a,b)=>!a.props.is_tunnel===!b.props.is_tunnel&&a.props.kind===b.props.kind&&
  (a.props.oneway||'')===(b.props.oneway||'')&&!a.props.is_link===!b.props.is_link&&eligibleBridge(a)===eligibleBridge(b);
const lengthOf=line=>line.slice(1).reduce((t,c,i)=>t+metres(line[i],c),0);
// b carried on from the end of a, when they overlap or meet end to start (one bridge cut at a map tile's edge).
function join(a,b){const k=Math.cos(a.line[0][1]*Math.PI/180),dir=l=>[(l.at(-1)[0]-l[0][0])*k,l.at(-1)[1]-l[0][1]],da=dir(a.line),db=dir(b.line),n=Math.hypot(...da)||1;
  const bl=da[0]*db[0]+da[1]*db[1]<0?[...b.line].reverse():b.line,end=a.line.at(-1),start=bl[0],touch=metres(end,start)<2;
  if(!touch&&(offLine(end,bl)>2||offLine(start,a.line)>2))return null;
  const along=p=>((p[0]-a.line[0][0])*k*da[0]+(p[1]-a.line[0][1])*da[1])/n,cut=along(end),rest=bl.filter(p=>along(p)>cut+1e-7);
  if(!rest.length)return null;const line=[...a.line,...rest];return {...a,key:line[0].join()+line.at(-1).join(),line,total:lengthOf(line)};}
const distinctCache=new WeakMap();
/** Each bridge and tunnel once: {key, line, half, total, props}. Map tiles repeat a road in every tile it touches and at
 *  every zoom level, each copy a little different: a copy lying along one already taken (longest first) is dropped, and
 *  pieces of one bridge cut at tile edges are joined back together. A twin carriageway or a footbridge beside a road is
 *  a different road and stays. */
export function distinctStructures(features){
  if(distinctCache.has(features))return distinctCache.get(features);
  const all=[];
  for(const f of features){const p=f.properties||{};if(!p.is_bridge&&!p.is_tunnel)continue;
    for(const coords of linesOf(f))if(coords.length>=2){
      const line=unwrapLine(coords);
      all.push({key:line[0].join()+line.at(-1).join(),line,half:HALF(p),total:lengthOf(line),props:p});
    }}
  all.sort((a,b)=>b.total-a.total);let kept=[];
  for(const s of all){const n=Math.min(8,s.line.length),samples=[...s.line.filter((_,i)=>i%Math.ceil(s.line.length/n)===0),s.line.at(-1)];
    const box=o=>{const xs=o.line.map(c=>c[0]),ys=o.line.map(c=>c[1]),m=.0005;return samples.every(c=>c[0]>=Math.min(...xs)-m&&c[0]<=Math.max(...xs)+m&&c[1]>=Math.min(...ys)-m&&c[1]<=Math.max(...ys)+m);};
    if(kept.some(o=>sameRoad(o,s)&&box(o)&&samples.every(c=>offLine(c,o.line)<=2.5)))continue;
    kept.push(s);}
  for(let joined=true;joined;){joined=false;
    outer:for(let i=0;i<kept.length;i++)for(let j=0;j<kept.length;j++){if(i===j||!sameRoad(kept[i],kept[j]))continue;
      const m=join(kept[i],kept[j]);if(m){kept=kept.filter((_,x)=>x!==i&&x!==j);kept.push(m);joined=true;break outer;}}}
  distinctCache.set(features,kept);return kept;
}
/** Keep the road tags with each span so the terrain can distinguish paths and rails from utilities. */
export const bridgeSpans=features=>distinctStructures(features).filter(s=>s.props.is_bridge);

const oneWayMain=p=>p.oneway==='yes'&&!p.is_link&&['major_road','highway'].includes(p.kind);
const midpoint=(a,b)=>[(a[0]+b[0])/2,(a[1]+b[1])/2];
const vector=(a,b)=>[(b[0]-a[0])*111320*Math.cos(a[1]*Math.PI/180),(b[1]-a[1])*110540];
const dot=(a,b)=>a[0]*b[0]+a[1]*b[1];
const heading=(a,b)=>{const v=vector(a,b),n=Math.hypot(...v)||1;return v.map(x=>x/n);};
const roadMatches=(p,q)=>p.kind===q.kind&&!(p.name&&q.name&&p.name!==q.name)&&
  !(p.ref&&q.ref&&p.ref!==q.ref);

// Cross-section between the inner shoulders. Walk both lines in the same direction.
// Reject a crossover, a diverging fork, or endpoints too staggered to share a slab.
function medianSection(a,ma,b,mb,half){
  const pa=pointAt(a,ma),pb=pointAt(b,mb),u=heading(pa,pointAt(a,ma+.5)),v=heading(pb,pointAt(b,mb+.5));
  const d=vector(pa,pb),offset=u[0]*d[1]-u[1]*d[0],gap=Math.abs(offset)-2*half;
  if(dot(u,v)<.95||Math.abs(dot(d,u))>6||gap<-.6||gap>5)return null;
  const side=Math.sign(offset);
  return {left:aside(a,ma,side*(half-.55)),right:aside(b,mb,-side*(half-.55)),side};
}
function medianRing(sections){
  const left=sections.map(s=>s.left),right=sections.map(s=>s.right);
  return [[...left,...right.reverse(),left[0]]];
}
function twinDecks(spans,levels){
  const twins=new Map();
  const candidates=spans.filter(s=>levels.has(s)&&oneWayMain(s.props));
  for(const a of candidates){
    if(twins.has(a))continue;
    for(const b of candidates){
      if(a===b||twins.has(b)||!roadMatches(a.props,b.props)||Math.abs(levels.get(a)-levels.get(b))>1)continue;
      if(String(a.props.layer??0)!==String(b.props.layer??0)||metres(a.line[0],b.line.at(-1))>2*a.half+8)continue;
      const back=b.line.slice().reverse();
      const n=a.line.length===2&&back.length===2?1:Math.ceil(Math.max(a.total,b.total)/5);
      const sections=Array.from({length:n+1},(_,i)=>medianSection(a.line,-OVER+(a.total+2*OVER)*i/n,back,-OVER+(b.total+2*OVER)*i/n,a.half));
      if(!sections.every(s=>s&&s.side===sections[0].side))continue;
      const pair={a,b,back,side:sections[0].side,rings:medianRing(sections),seams:[sections[0],sections.at(-1)]};
      twins.set(a,pair);twins.set(b,pair);
      const level=Math.max(levels.get(a),levels.get(b));
      levels.set(a,level);levels.set(b,level);
      break;
    }
  }
  return twins;
}

// Index just the directed ends of eligible surface roads. Tile copies can end
// at different distances along the same approach; prefer the longer continuation.
function approachIndex(roads,lat){
  const xScale=111320*Math.cos(lat*Math.PI/180)/5,yScale=110540/5,bins=new Map();
  function cell(c){return [Math.floor(c[0]*xScale),Math.floor(c[1]*yScale)];}
  for(const f of roads){
    const p=f.properties;
    if(!p||!oneWayMain(p)||p.is_bridge||p.is_tunnel)continue;
    for(const coords of linesOf(f))if(coords.length>1){
      for(const reverse of [false,true]){
        const [x,y]=cell(reverse?coords.at(-1):coords[0]),key=[x,y,reverse].join();
        if(!bins.has(key))bins.set(key,[]);
        bins.get(key).push({coords,p});
      }
    }
  }
  return (c,reverse)=>{
    const [cx,cy]=cell(c),near=[];
    for(let x=cx-1;x<=cx+1;x++)for(let y=cy-1;y<=cy+1;y++)near.push(...(bins.get([x,y,reverse].join())||[]));
    return near;
  };
}
const APPROACH_LENGTH=120;
function traceApproach(line,atEnd,reverse,props,near){
  const path=[atEnd?line.at(-1):line[0]],seen=new Set();
  let u=heading(atEnd?line.at(-2):line[1],path[0]),length=0;
  while(length<APPROACH_LENGTH){
    const end=path.at(-1);
    let best=null,score=0;
    for(const {coords,p} of near(end,reverse)){
      if(seen.has(coords)||!roadMatches(props,p))continue;
      const first=reverse?coords.at(-1):coords[0],second=reverse?coords.at(-2):coords[1];
      if(metres(first,end)>2.5)continue;
      const alignment=dot(u,heading(first,second));
      if(alignment<.92)continue;
      const rank=alignment+Math.min(APPROACH_LENGTH,lengthOf(coords))*.0001;
      if(rank>score){best=coords;score=rank;}
    }
    if(!best)break;
    seen.add(best);
    for(let i=1;i<best.length;i++){
      const from=path.at(-1),to=best[reverse?best.length-1-i:i],d=metres(from,to);
      if(!d)continue;
      u=heading(from,to);
      if(length+d>=APPROACH_LENGTH){path.push(along(from,to,d,APPROACH_LENGTH-length));return path;}
      path.push(to);length+=d;
    }
  }
  return path;
}
function approachMedian(pair,atEnd,near){
  const {a,b,back}=pair;
  const l=traceApproach(a.line,atEnd,!atEnd,a.props,near),r=traceApproach(back,atEnd,atEnd,b.props,near);
  const end=Math.min(lengthOf(l),lengthOf(r)),side=atEnd?pair.side:-pair.side;
  // Start at the exact edge of the raised median, including its approach slab.
  const sections=[pair.seams[atEnd?1:0]];
  for(let m=OVER+4;m<end+4;m+=4){
    const at=Math.min(m,end);
    if(at<=OVER)break;
    const section=medianSection(l,at,r,at,a.half);
    if(!section||section.side!==side)break;
    sections.push(section);
    if(at===end)break;
  }
  return sections.length>1?{type:'Feature',properties:{part:'approach-median'},geometry:{type:'Polygon',coordinates:medianRing(sections)}}:null;
}

// A short deck's top: a hair above the ground where it is stood (the road just before and after the bridge), which
// carve.js has made level at the deck's height, so the painted road runs onto the deck without a step. Until that
// ground has loaded, the same height worked out from the ground as surveyed.
function shortDeckLevel({line,total},ground,ends){
  const seated=standSpots(line,total,0).map(ground).filter(Number.isFinite);
  const level=seated.length?Math.max(...seated):deckLevel(line,total,c=>{const h=ends(c);return Number.isFinite(h)?h:ground(c);});
  return level+FLUSH;
}

/** Bridge decks and tunnel portals for what is on screen. `ground(lngLat)` is the terrain height there (metres);
 *  `ends(lngLat)` the ground before carving, for where a deck meets it. `paths` ([{coords:[[lng,lat]…], color}]) are
 *  the routes and tracks: their stretches along a deck are drawn on its top. `gap` (metres) is how far a shape is kept
 *  from the edge of an elevation tile it is cut at: more than the map's drawing grid at the zoom on screen. `roads` contains
 *  nearby surface roads for continuing the median beyond a pair of decks. */
export function structures(features,ground,{ends=ground,paths=[],roads=[],gap=.04}={}){
  const out=[];stood.gap=gap;
  const spans=distinctStructures(features),levels=new Map();
  for(const span of spans)if(!span.props.is_tunnel&&span.total>=4&&span.total<PIERS_FROM){
    const level=shortDeckLevel(span,ground,ends);
    if(Number.isFinite(level))levels.set(span,level);
  }
  const twins=twinDecks(spans,levels);
  const approaches=twins.size?approachIndex(roads,spans[0].line[0][1]):null;
  for(const span of spans){const {line,half,total,props:p}=span;if(total<4)continue;
      if(p.is_tunnel){// The opening at each end: a dark mouth on the ground, darkest inside (drawn over routes and tracks,
        // which stop where the tunnel starts: see outsideTunnels), a soft shadow around it.
        for(const [a,b] of [[line[0],line[1]],[line.at(-1),line.at(-2)]]){const d=metres(a,b)||1,at=t=>[a[0]+(b[0]-a[0])*t/d,a[1]+(b[1]-a[1])*t/d];
          out.push({type:'Feature',properties:{part:'mouth-shade'},geometry:{type:'Polygon',coordinates:quad(at(-2.5),at(Math.min(d,6)),half+3)}});
          out.push({type:'Feature',properties:{part:'mouth'},geometry:{type:'Polygon',coordinates:quad(at(-.6),at(Math.min(d,5)),half+1.4)}});}continue;}
      if(total<PIERS_FROM){
        const level=levels.get(span);
        if(level===undefined)continue;
        const twin=twins.get(span),slab=ribbon(line,half,-half,OVER);
        // Recess the arrow slightly into the asphalt. Its pale inlay extends under
        // the opaque slab to an anchor on the bank, just like the dashed lane lines.
        if(oneWayMain(p)&&total>=12){
          const m=total/2,arrow=[[-2.1,-.22],[.25,-.22],[.25,-.85],[2.1,0],[.25,.85],[.25,.22],[-2.1,.22]];
          const hole=arrow.map(([x,y])=>aside(line,m+x,y));hole.push(hole[0]);
          slab.push(Math.sign(area(hole))===Math.sign(area(slab[0]))?hole.reverse():hole);
          out.push(...stood('inlay',ribbon(line,1,-1,OVER-.2),standSpots(line,total,0),.25,ground,g=>({base:Math.max(.02,level-g-.09),top:Math.max(.04,level-g-.04)})));
        }
        out.push(...stood('deck',slab,standSpots(line,total,0),1,ground,g=>{const top=Math.max(FLUSH,level-g);return {base:Math.max(.02,top-DECK),top};}));
        for(const side of [1,-1]){
          if(side===twin?.side)continue;
          out.push(...stood('wall',ribbon(line,...FASCIA(half).map(o=>side*o),OVER),standSpots(line,total,side*(half+.25)),.12,ground,g=>({base:Math.max(.02,level-.25-g),top:Math.max(.1,level+WALL-g)})));
          const off=side*(half+EDGE-.15);
          out.push(...stood('rail',ribbon(line,off+.15,off-.15,OVER),standSpots(line,total,off),.1,ground,g=>({
            base:Math.max(.02,level+WALL-g),capBase:Math.max(.06,level+RAIL-.19-g),top:Math.max(.1,level+RAIL-g)})));
        }
        if(twin?.a===span){
          const spots=[-OVER/2,total+OVER/2].map((m,i)=>{
            const s=medianSection(line,m,twin.back,i?twin.b.total+OVER/2:-OVER/2,half);
            return s?midpoint(s.left,s.right):null;
          }).filter(Boolean);
          out.push(...stood('median',twin.rings,spots,.2,ground,g=>({base:Math.max(.02,level-g-.3),top:Math.max(.1,level-g+.11)})));
          for(const atEnd of [false,true]){const median=approachMedian(twin,atEnd,approaches);if(median)out.push(median);}
        }
        // Round, feathered shadow ends fit inside the abutments. Leave flush
        // crossings alone and keep the crossing road's graded surface intact.
        if(['highway','major_road'].includes(p.kind)&&!p.is_link){
          const inset=carveInset(total)+(ROAD_W[p.kind]+3)/2,floor=ground(pointAt(line,total/2));
          if(total>2*inset&&Number.isFinite(floor)&&level-floor>DECK+1){
            const coords=[pointAt(line,inset),...line.slice(1,-1).filter(c=>{const [m]=beside(c,line);return m>inset&&m<total-inset;}),pointAt(line,total-inset)];
            out.push({type:'Feature',properties:{part:'shadow',kind:p.kind},geometry:{type:'LineString',coordinates:coords}});
          }
        }
        out.push(...deckMarkings(line,total,half,p,level,ground));
        for(const path of paths)out.push(...onDeck(path,line,total,half,ground,(_,h)=>Math.max(FLUSH,level-h)));continue;}
      // A deck from the ground at one end to the ground at the other, never dipping below the ground under it.
      const pick=c=>{const h=ends(c);return Number.isFinite(h)?h:ground(c);},g0=pick(line[0]),g1=pick(line.at(-1));if(!Number.isFinite(g0)||!Number.isFinite(g1))continue;
      const deckAt=s=>g0+(g1-g0)*s/total,topAt=(s,here)=>Math.max(FLUSH,deckAt(s)-here+FLUSH);
      // Pieces break where carve.js starts lowering the ground (the edge of the cut is steep, and MapLibre stands a piece
      // on the ground at its centre, so no centre may sit on that edge), then every STEP metres in between.
      const inset=Math.min(carveInset(total),total/2),split=(from,to)=>{const n=Math.max(1,Math.ceil((to-from)/STEP));return Array.from({length:n},(_,i)=>from+(to-from)*i/n);};
      const cuts=[...split(0,inset),...split(inset,total-inset),...split(total-inset,total),total].filter((c,i,a)=>!i||c-a[i-1]>.5);
      for(let i=1;i<cuts.length;i++){const m0=cuts[i-1],m1=cuts[i],s=pointAt(line,m0-.4),e=pointAt(line,m1+.4),ring=quad(s,e,half),here=ground(standOn(ring));
        if(!Number.isFinite(here))continue;const top=topAt((m0+m1)/2,here),base=Math.max(.02,top-DECK);
        out.push({type:'Feature',properties:{part:'deck',base,top},geometry:{type:'Polygon',coordinates:ring}});
        // A thin pale edge (fascia) along both sides, measured from the ground at their own centres (off to the side, perhaps on a slope).
        for(const side of [1,-1]){const ring=band(s,e,...FASCIA(half).map(o=>side*o)),g=ground(standOn(ring)),shift=Number.isFinite(g)?here-g:0;
          out.push({type:'Feature',properties:{part:'wall',base:Math.max(.02,base-.15+shift),top:Math.max(.1,top+WALL+shift)},geometry:{type:'Polygon',coordinates:ring}});
          const rail=band(s,e,...PARAPET(half).map(o=>side*o)),gr=ground(standOn(rail)),up=Number.isFinite(gr)?here-gr:0;
          out.push({type:'Feature',properties:{part:'rail',base:Math.max(.02,top+WALL+up),top:Math.max(.1,top+RAIL+up)},geometry:{type:'Polygon',coordinates:rail}});}}
      // Piers under long bridges, wherever the deck is well clear of the ground (an overpass over a road spans it without).
      if(total>=PIERS_FROM)for(let m=PIER_EVERY/2;m<total-PIER_EVERY/4;m+=PIER_EVERY){const ring=quad(pointAt(line,m-.8),pointAt(line,m+.8),Math.max(1,half*.6)),here=ground(standOn(ring));if(!Number.isFinite(here))continue;
        const base=topAt(m,here)-DECK;if(base<3)continue;
        out.push({type:'Feature',properties:{part:'pier',base:0,top:base},geometry:{type:'Polygon',coordinates:ring}});}
      for(const path of paths)out.push(...onDeck(path,line,total,half,ground,topAt));}
  return {type:'FeatureCollection',features:out};
}

// The stretches of a route or track that run along a bridge, at the height of its deck.
function onDeck({coords,color,width,casing},line,total,half,ground,topAt){
  const out=[],ref=line[0],k=111320*Math.cos(ref[1]*Math.PI/180),M=c=>[(c[0]-ref[0])*k,(c[1]-ref[1])*110540],P=line.map(M);
  const xs=P.map(p=>p[0]),ys=P.map(p=>p[1]),pad=half+5,box=[Math.min(...xs)-pad,Math.min(...ys)-pad,Math.max(...xs)+pad,Math.max(...ys)+pad];
  // Where a point is along the bridge, and how far from it.
  const place=q=>{let best=null,s0=0;for(let i=1;i<P.length;i++){const a=P[i-1],b=P[i],len=Math.hypot(b[0]-a[0],b[1]-a[1]);if(!len)continue;
    const ux=(b[0]-a[0])/len,uy=(b[1]-a[1])/len,t=Math.max(0,Math.min(len,(q[0]-a[0])*ux+(q[1]-a[1])*uy)),off=Math.hypot(q[0]-a[0]-ux*t,q[1]-a[1]-uy*t);
    if(!best||off<best.off)best={off,s:s0+t,ux,uy};s0+=len;}return best;};
  for(let i=1;i<coords.length;i++){const A=M(coords[i-1]),B=M(coords[i]);
    if(Math.max(A[0],B[0])<box[0]||Math.min(A[0],B[0])>box[2]||Math.max(A[1],B[1])<box[1]||Math.min(A[1],B[1])>box[3])continue;
    const d=Math.hypot(B[0]-A[0],B[1]-A[1]),n=Math.max(1,Math.ceil(d/STEP));if(!d)continue;
    for(let j=0;j<n;j++){const s=along(coords[i-1],coords[i],d,d*j/n),e=along(coords[i-1],coords[i],d,d*(j+1)/n),mid=[(s[0]+e[0])/2,(s[1]+e[1])/2];
      const at=place(M(mid));if(!at||at.off>half+1||at.s<=0||at.s>=total)continue;
      // Along the bridge, not across it (a trail passing under it crosses).
      if(Math.abs(((B[0]-A[0])*at.ux+(B[1]-A[1])*at.uy)/d)<.8)continue;
      const here=ground(mid);if(!Number.isFinite(here))continue;
      out.push({type:'Feature',properties:{part:'path',color,width,casing,elevation:here+topAt(at.s,here)+.12},geometry:{type:'LineString',coordinates:[s,e]}});}}
  return out;
}

// The road's lane lines carried across a level deck, as thin strips on top. A dashed line is one strip with the gaps cut
// out as holes, not separate dashes: MapLibre stands each shape on the ground at its own middle, and one shape keeps
// them all at the deck's height.
// MapLibre stands a shape on the ground at the average of its outline points. Far away it draws the ground from coarser
// tiles, where the cut under a bridge is shallower, so a slab stood over the cut rises out of place. A tiny hole made of
// many points, on the road just before the bridge (firm ground, the same at every level of detail), moves that average
// there. The hole is a few centimetres across (2 m in a deck, under which nothing shows) and is filled by a plug.
// The two places a bridge's shapes can be stood: on the road just before it and just after, `off` metres to the left.
const standSpots=(line,total,off)=>[-OVER/2,total+OVER/2].map(m=>aside(line,m,off));
// MapLibre reads that ground from one elevation tile, and a shape lying across the edge between two is drawn once from
// each side: the copy from the far side reads the ground at the edge instead (in the cut, perhaps), and hangs below the
// real one. So a shape is first cut along those edges, and each part is stood at the bridge end it reaches.
const GRID=2**17,tileX=lng=>(lng+180)/360*GRID,tileY=lat=>(1-Math.log(Math.tan(Math.PI/4+lat*Math.PI/360))/Math.PI)/2*GRID;
const lngOfX=x=>x/GRID*360-180,latOfY=y=>Math.atan(Math.sinh(Math.PI*(1-2*y/GRID)))*180/Math.PI;
// The part of a closed ring on one side of a line of longitude (axis 0) or latitude (axis 1).
function clip(ring,axis,v,sign){const pts=ring.slice(0,-1),out=[],inn=p=>sign*(p[axis]-v)>=0;
  pts.forEach((p,i)=>{const q=pts[(i+1)%pts.length];if(inn(p))out.push(p);if(inn(p)!==inn(q)){const t=(v-p[axis])/(q[axis]-p[axis]),x=[p[0]+(q[0]-p[0])*t,p[1]+(q[1]-p[1])*t];x[axis]=v;out.push(x);}});
  return out.length>2?[...out,out[0]]:null;}
/** A polygon's rings cut along the edges of the elevation tiles: one set of rings per tile it lies in, each kept `gap`
 *  metres clear of the edge (a part that so much as touches the edge is still drawn from both sides). */
export function splitAtGrid(rings,gap=.04){const xs=rings[0].map(c=>tileX(c[0])),ys=rings[0].map(c=>tileY(c[1]));let parts=[rings];
  const clear=[gap/(111320*Math.cos(rings[0][0][1]*Math.PI/180)),gap/110540];
  const cut=(axis,v)=>{parts=parts.flatMap(r=>[-1,1].map(sign=>{const at=v+sign*clear[axis],outer=clip(r[0],axis,at,sign);return outer&&[outer,...r.slice(1).map(h=>clip(h,axis,at,sign)).filter(Boolean)];}).filter(Boolean));};
  for(let x=Math.floor(Math.min(...xs))+1;x<=Math.floor(Math.max(...xs));x++)cut(0,lngOfX(x));
  for(let y=Math.floor(Math.min(...ys))+1;y<=Math.floor(Math.max(...ys));y++)cut(1,latOfY(y));
  return parts;}
const inside=(q,ring)=>{let hit=false;for(let i=1;i<ring.length;i++){const a=ring[i-1],b=ring[i];if((a[1]>q[1])!==(b[1]>q[1])&&q[0]<a[0]+(b[0]-a[0])*(q[1]-a[1])/(b[1]-a[1]))hit=!hit;}return hit;};
// A shape stood on the ground at one of `spots` (the first that lies inside it), with the plug that fills the hole made
// there (the plug stands on the ground at the hole, so it is level with the shape around it). `heights(ground)` gives
// {base, top} for a piece stood on that ground. A part with none of the spots in it stands on the ground at its middle.
function stood(part,rings,spots,radius,ground,heights,extra={}){const out=[],make=(coordinates,g)=>({type:'Feature',properties:{part,...extra,...heights(g)},geometry:{type:'Polygon',coordinates}});
  for(const piece of splitAtGrid(rings,stood.gap)){const k=111320*Math.cos(piece[0][0][1]*Math.PI/180),circle=(c,r,n)=>Array.from({length:n},(_,i)=>[c[0]+Math.cos(i/n*2*Math.PI)*r/k,c[1]+Math.sin(i/n*2*Math.PI)*r/110540]);
    const spot=spots.find(c=>circle(c,radius*1.2,12).every(q=>inside(q,piece[0])));
    if(!spot){const g=ground(standOn(piece));if(Number.isFinite(g))out.push(make(piece,g));continue;}
    const hole=circle(spot,radius,Math.max(48,9*piece.reduce((t,r)=>t+r.length-1,0)));hole.push(hole[0]);piece.push(Math.sign(area(hole))===Math.sign(area(piece[0]))?hole.reverse():hole);
    const g=ground(standOn(piece)),plug=[[...piece.at(-1)].reverse()],gp=ground(standOn(plug));
    if(Number.isFinite(g)&&Number.isFinite(gp))out.push(make(piece,g),make(plug,gp));}
  return out;}
const area=r=>r.slice(1).reduce((t,c,i)=>t+(r[i][0]*c[1]-c[0]*r[i][1]),0);
function deckMarkings(line,total,half,p,level,ground){const out=[];
  for(const m of markingsFor(p)){const off=m.at*2*half,rings=ribbon(line,off+.1,off-.1,OVER);
    if(m.dashed)for(let a=3;a<total-1;a+=9){const hole=band(pointAt(line,a),pointAt(line,Math.min(total+.3,a+6)),off+.08,off-.08)[0];
      rings.push(Math.sign(area(hole))===Math.sign(area(rings[0]))?hole.reverse():hole);}
    out.push(...stood('mark',rings,standSpots(line,total,off),.07,ground,g=>({base:Math.max(.02,level-g+.01),top:Math.max(.05,level-g+.05)}),{colour:m.colour}));}
  return out;}

// The extrusion shader wraps this swatch along each vertical face. The uprights
// and the solid handrail use the very same footprint, tile split and bank anchor.
export function railPostImage(dark){
  const c=COLOURS[dark?'dark':'light'],rgb=hex=>[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16));
  const post=rgb(c.rail),panel=rgb(c.railPanel),width=16,height=2,data=new Uint8Array(width*height*4);
  for(let i=0;i<width*height;i++)data.set([...(i%width<3?post:panel),255],4*i);
  return {width,height,data};
}

export function structureLayers(dark,lat=0){
  const c=COLOURS[dark?'dark':'light'],source='structures-3d',part=['get','part'];
  const extrusion={'fill-extrusion-base':['get','base'],'fill-extrusion-height':['get','top'],'fill-extrusion-opacity':1,'fill-extrusion-vertical-gradient':true};
  return [
    // Tunnel mouths: draped on the ground, over the route and track lines (moved above them when the map is built).
    {id:'tunnel-mouth-shade',source,type:'fill',minzoom:14,filter:['==',part,'mouth-shade'],paint:{'fill-color':'#000','fill-opacity':dark?.35:.22}},
    {id:'tunnel-mouths',source,type:'fill',minzoom:14,filter:['==',part,'mouth'],paint:{'fill-color':dark?'#050607':'#15191c','fill-opacity':.92}},
    {id:'bridge-approach-medians',source,type:'fill',minzoom:15,filter:['==',part,'approach-median'],paint:{'fill-color':c.median}},
    ...['major_road','highway'].map(kind=>({id:'bridge-shadow-'+kind,source,type:'line',minzoom:16,
      filter:['all',['==',part,'shadow'],['==',['get','kind'],kind]],layout:{'line-cap':'round','line-join':'round'},
      paint:{'line-color':c.shadow,'line-opacity':.23,'line-width':metreWidth(ROAD_W[kind]+3,lat),'line-blur':metreWidth(3.5,lat)}})),
    {id:source,source,type:'fill-extrusion',filter:['has','top'],paint:{...extrusion,
      'fill-extrusion-base':['coalesce',['get','capBase'],['get','base']],
      'fill-extrusion-color':['match',part,'portal',c.portal,'wall',c.wall,'rail',c.rail,'median',c.medianDeck,'inlay',c.lane,'pier',c.pier,'mark',['match',['get','colour'],'centre',c.centre,c.lane],c.deck]}},
    {id:'bridge-rail-posts',source,type:'fill-extrusion',filter:['has','capBase'],paint:{...extrusion,
      'fill-extrusion-height':['get','capBase'],'fill-extrusion-pattern':'bridge-rail-posts'}}
  ];
}

/** A recorded track ([[lng,lat]…]) with its crossings of a bridge's line redrawn through the opening under the bridge.
 *  A track that went under a bridge is often recorded a few metres off, over the bank at one end of it or across the
 *  road just beyond: drawn on the 3D ground it would climb the bank and cross the road on top. Only the drawing is
 *  moved, and only where the track crosses the road (one that runs along the road, over the bridge, is left alone).
 *  `spans` are bridges as from distinctStructures(): {line, half, total}. */
/** A route or track line without its stretches inside tunnels ([[lng,lat]…] pieces): it goes in at one mouth and comes
 *  out of the other. Only lines that run along the tunnel (within a few metres of it, GPS drift allowed) are cut. */
export function outsideTunnels(coords,tunnels){
  const near=tunnels.filter(t=>t.total>=6);if(!near.length||coords.length<2)return [coords];
  const k=111320*Math.cos((coords[0][1]||0)*Math.PI/180),DRIFT=8;
  const boxes=near.map(t=>{const pad=(t.half+DRIFT+5),xs=t.line.map(c=>c[0]),ys=t.line.map(c=>c[1]);return [Math.min(...xs)-pad/k,Math.min(...ys)-pad/110540,Math.max(...xs)+pad/k,Math.max(...ys)+pad/110540];});
  const inBox=(c,b)=>c[0]>b[0]&&c[0]<b[2]&&c[1]>b[1]&&c[1]<b[3],crosses=(p,c,b)=>Math.max(p[0],c[0])>b[0]&&Math.min(p[0],c[0])<b[2]&&Math.max(p[1],c[1])>b[1]&&Math.min(p[1],c[1])<b[3];
  // Inside: beside the tunnel's line, between its mouths, and heading along it (a route on the road above crosses it).
  const dirs=near.map(t=>{const a=t.line[0],b=t.line.at(-1),x=(b[0]-a[0])*k,y=(b[1]-a[1])*110540,l=Math.hypot(x,y)||1;return [x/l,y/l];});
  const inside=(c,dx,dy)=>near.some((t,i)=>{if(!inBox(c,boxes[i]))return false;const [s,off]=beside(c,t.line);if(!(s>1&&s<t.total-1&&off<t.half+DRIFT))return false;
    const l=Math.hypot(dx,dy);return !l||Math.abs((dx*dirs[i][0]+dy*dirs[i][1])/l)>.6;});
  // Points every 2 m near a tunnel, so a long straight segment through one is cut too.
  const out=[];let cur=[coords[0]];
  for(let i=1;i<coords.length;i++){const a=coords[i-1],b=coords[i],dx=(b[0]-a[0])*k,dy=(b[1]-a[1])*110540;
    const n=boxes.some(x=>crosses(a,b,x))?Math.min(400,Math.max(1,Math.ceil(metres(a,b)/2))):1;
    for(let j=1;j<=n;j++){const c=j===n?b:[a[0]+(b[0]-a[0])*j/n,a[1]+(b[1]-a[1])*j/n];
      if(inside(c,dx,dy)){if(cur.length>1)out.push(cur);cur=[];}else cur.push(c);}}
  if(cur.length>1)out.push(cur);return out;}

export function underBridges(coords,spans){
  const DRIFT=12,k=111320*Math.cos((coords[0]?.[1]||0)*Math.PI/180),near=(c,box)=>c[0]>box[0]&&c[0]<box[2]&&c[1]>box[1]&&c[1]<box[3];
  for(const {line,half,total} of spans){if(total<8)continue;
    const pad=half+DRIFT+15,xs=line.map(c=>c[0]),ys=line.map(c=>c[1]),box=[Math.min(...xs)-pad/k,Math.min(...ys)-pad/110540,Math.max(...xs)+pad/k,Math.max(...ys)+pad/110540];
    const hits=(p,c)=>Math.max(p[0],c[0])>box[0]&&Math.min(p[0],c[0])<box[2]&&Math.max(p[1],c[1])>box[1]&&Math.min(p[1],c[1])<box[3];
    if(!coords.some((c,i)=>i&&hits(coords[i-1],c)))continue;
    // The clear floor under the bridge, between the walls of the cut at its two ends.
    const edge=Math.min(carveInset(total)+4.5,total/2),lo=edge,hi=total-edge,out=[];
    const moved=(c,dx,dy)=>{const [s,off]=beside(c,line);if(s<=-DRIFT||s>=total+DRIFT||(s>=lo&&s<=hi))return c;
      const a=pointAt(line,Math.max(0,Math.min(total-1,s))),b=pointAt(line,Math.max(0,Math.min(total-1,s))+1),ux=(b[0]-a[0])*k,uy=(b[1]-a[1])*110540,l=Math.hypot(ux,uy)||1,d=Math.hypot(dx,dy)||1;
      if(Math.abs((dx*ux+dy*uy)/(l*d))>.6)return c;// along the road, not across it
      const by=((s<lo?lo:hi)-s)*Math.max(0,Math.min(1,(half+12-off)/9));return [c[0]+ux/l*by/k,c[1]+uy/l*by/110540];};
    for(let i=0;i<coords.length;i++){const c=coords[i],p=coords[i-1],n=coords[i+1]||c;
      // Thinned tracks have few points: the stretch near the bridge is filled in every 3 m before it is moved.
      if(p&&hits(p,c)){const dx=(c[0]-p[0])*k,dy=(c[1]-p[1])*110540,m=Math.min(200,Math.ceil(Math.hypot(dx,dy)/3));
        for(let j=1;j<m;j++){const q=[p[0]+(c[0]-p[0])*j/m,p[1]+(c[1]-p[1])*j/m];if(near(q,box))out.push(moved(q,dx,dy));}}
      const q=p||c;out.push(near(c,box)?moved(c,(n[0]-q[0])*k,(n[1]-q[1])*110540):c);}
    coords=out;}
  return coords;
}

/** The finished ends of the close-up roads: a disc as wide as the road at every end of every road line, drawn on the
 *  ground under the road surfaces. Road lines end square (so the paint stops dead at a bridge); the discs round the
 *  ends everywhere else: dead ends, and the joints where one mapped stretch of a road meets the next at an angle.
 *  None is put where a road meets a bridge or tunnel. Each has {kind: the road's class, edge: true for the wider disc
 *  in the edge colour}. `features` are the map tiles' road features on screen. */
export function roadEnds(features){
  const not=[],ends=new Map(),k=111320*Math.cos((features[0]?linesOf(features[0])[0]?.[0]?.[1]:0)*Math.PI/180||0);
  for(const f of features){const p=f.properties||{};if(p.is_bridge||p.is_tunnel)for(const l of linesOf(f))if(l.length>1)not.push(l[0],l.at(-1));}
  for(const f of features){const p=f.properties||{},kind=classOf(p);if(!kind||p.is_bridge||p.is_tunnel)continue;
    for(const l of linesOf(f))if(l.length>1)for(const c of [l[0],l.at(-1)]){const key=kind+c[0].toFixed(5)+','+c[1].toFixed(5);if(!ends.has(key))ends.set(key,{c,kind,f});}}
  const w=Object.fromEntries(CLASSES.map(c=>[c.id,[c.w/2,c.w/2+(c.dirt?VERGE:EDGE)]])),out=[];
  // Where a paved road ends at dirt roads (the pavement stops, tracks go on), the junction is a round paved apron drawn
  // over the dirt, wide enough to cover the paved road's square end and its edge lines: no asphalt stub poking into the
  // track and no pale edge ring.
  // Map tiles repeat a road once per tile, so pieces are compared by direction: every paved piece touching the point
  // must end there and leave the same way (copies of one road); one passing through, or leaving another way, is a
  // paved road that goes on.
  // Points are filed in a grid of 3 m cells, so each end only looks at the few points around it (a dense neighbourhood
  // has tens of thousands; comparing every end with every point froze phones).
  const cell=c=>[Math.round(c[0]*k/3),Math.round(c[1]*110540/3)],dirtCells=new Set(),pavedCells=new Map();
  for(const f of features){const p=f.properties||{},kind=classOf(p);if(!kind||p.is_bridge||p.is_tunnel)continue;
    for(const l of linesOf(f))for(let j=0;j<l.length;j++){const [x,y]=cell(l[j]);if(kind==='dirt')dirtCells.add(x+','+y);else{const key=x+','+y;let list=pavedCells.get(key);if(!list)pavedCells.set(key,list=[]);list.push([l,j]);}}}
  const around=(c,fn)=>{const [x,y]=cell(c);for(let dx=-1;dx<=1;dx++)for(let dy=-1;dy<=1;dy++)if(fn(x+dx+','+(y+dy)))return true;return false;};
  const near=(a,b)=>Math.abs(a[0]-b[0])*k<3&&Math.abs(a[1]-b[1])*110540<3;
  const apron=(c,kind)=>{if(kind==='dirt'||!around(c,key=>dirtCells.has(key)))return false;let way=null,ok=true;
    around(c,key=>{for(const [l,j] of pavedCells.get(key)||[]){if(!near(l[j],c))continue;if(j>0&&j<l.length-1){ok=false;return true;}
      const n=j?l[j-1]:l[1];if(!n)continue;const b=Math.atan2((n[1]-c[1])*110540,(n[0]-c[0])*k);
      if(way===null)way=b;else if(Math.abs(Math.atan2(Math.sin(b-way),Math.cos(b-way)))>.35){ok=false;return true;}}return false;});
    return ok;};
  for(const {c,kind,f} of ends.values()){if(not.some(b=>Math.abs(b[0]-c[0])*k<3&&Math.abs(b[1]-c[1])*110540<3))continue;
    if(apron(c,kind)){const r=w[kind][1]+.1,ring=Array.from({length:28},(_,i)=>[c[0]+Math.cos(i/14*Math.PI)*r/k,c[1]+Math.sin(i/14*Math.PI)*r/110540]);ring.push(ring[0]);
      out.push({type:'Feature',properties:{kind,apron:true},geometry:{type:'Polygon',coordinates:[ring]}});continue;}
    w[kind].forEach((r,edge)=>{const ring=Array.from({length:20},(_,i)=>[c[0]+Math.cos(i/10*Math.PI)*r/k,c[1]+Math.sin(i/10*Math.PI)*r/110540]);ring.push(ring[0]);
      out.push({type:'Feature',properties:{kind,edge:!!edge},geometry:{type:'Polygon',coordinates:[ring]}});});}
  return {type:'FeatureCollection',features:out};
}
/** The two layers that draw them, for a source named `road-ends`: edges first, surfaces over them. They go just under
 *  the first road surface layer (`roadEndLayers.before`), so every road surface is drawn over them. */
export function roadEndLayers(dark){const c=COLOURS[dark?'dark':'light'],dirt=['==',['get','kind'],'dirt'];
  return [{id:'roads-3d-ends-edge',type:'fill',source:'road-ends',minzoom:15,filter:['get','edge'],paint:{'fill-color':['case',dirt,c.verge,c.shoulder],'fill-antialias':false}},
    {id:'roads-3d-ends',type:'fill',source:'road-ends',minzoom:15,filter:['all',['!',['get','edge']],['!',['has','apron']]],paint:{'fill-color':['case',dirt,c.dirt,c.asphalt],'fill-antialias':false}}];}
/** The paved aprons where pavement meets dirt roads: over every road surface and line (see roadEnds). */
export const apronLayer=dark=>({id:'roads-3d-aprons',type:'fill',source:'road-ends',minzoom:15,filter:['has','apron'],paint:{'fill-color':COLOURS[dark?'dark':'light'].asphalt,'fill-antialias':false}});
roadEndLayers.before='roads-3d-'+CLASSES[0].id;
