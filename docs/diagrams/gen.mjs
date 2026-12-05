// Generates the README diagrams (light + dark) into <repo>/docs/diagrams. Usage: node docs/diagrams/gen.mjs .
import {writeFileSync,mkdirSync} from 'node:fs';
const out=process.argv[2]+'/docs/diagrams';mkdirSync(out,{recursive:true});

const themes={
  light:{card:'#fbf9f4',glow:'#e9e4d9',node:'#f4f1ea',text:'#173e36',muted:'#4b655e',accent:'#173e36',sage:'#3f7d68',sageSoft:'rgba(63,125,104,.10)',terra:'#c06942',terraSoft:'rgba(192,105,66,.13)',border:'rgba(23,62,54,.14)',strong:'rgba(23,62,54,.26)',edge:.42},
  dark:{card:'#181e1c',glow:'#202826',node:'#111514',text:'#e8edea',muted:'#9aa9a3',accent:'#8cb8a8',sage:'#8cb8a8',sageSoft:'rgba(140,184,168,.10)',terra:'#d47b53',terraSoft:'rgba(212,123,83,.16)',border:'rgba(232,237,234,.12)',strong:'rgba(232,237,234,.22)',edge:.5}
};
const SANS='-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif',MONO='ui-monospace,SFMono-Regular,Menlo,Consolas,monospace';
const esc=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;');
const n=x=>+x.toFixed(4);

function diagram({title,desc,caption,height,foot,T,body}){
  const els=[];
  const api={
    // lines: strings, or [text,class] with class l (label), s (small muted), m (mono)
    node(x,y,w,h,lines,{kind=''}={}){
      const gap=15,cy=y+h/2,first=cy-(lines.length-1)*gap/2+4;
      els.push(`<rect class="n ${kind}" x="${x}" y="${y}" width="${w}" height="${h}" rx="12"/>`+lines.map((l,i)=>{const [t,c]=Array.isArray(l)?l:[l,'l'];return `<text class="${c}" x="${x+w/2}" y="${first+i*gap}">${esc(t)}</text>`;}).join(''));
    },
    edge(d,kind=''){els.push(`<path class="e ${kind}" d="${d}" marker-end="url(#${kind.includes('t')?'at':'aa'})"/>`);},
    line(d,kind=''){els.push(`<path class="e ${kind}" d="${d}"/>`);},
    text(x,y,t,c='s',anchor='middle'){els.push(`<text class="${c}" x="${x}" y="${y}" style="text-anchor:${anchor}">${esc(t)}</text>`);},
    // a dot travelling along d between t0 and t1 seconds of the loop
    pulse(d,t0,t1,kind='a'){
      const a=n(t0/T),b=n(t1/T),e=.012;
      els.push(`<circle class="p ${kind}" r="3.6" opacity="0"><animateMotion dur="${T}s" repeatCount="indefinite" calcMode="linear" keyPoints="0;0;1;1" keyTimes="0;${a};${b};1" path="${d}"/><animate attributeName="opacity" dur="${T}s" repeatCount="indefinite" values="0;0;1;1;0;0" keyTimes="0;${n(a-e)};${a};${b};${n(b+e)};1"/></circle>`);
    },
    // a node outline that lights up between t0 and t1
    lit(x,y,w,h,t0,t1,kind='t'){
      const a=n(t0/T),b=n(t1/T),e=.03;
      els.push(`<rect class="lit ${kind}" x="${x}" y="${y}" width="${w}" height="${h}" rx="12" opacity="0"><animate attributeName="opacity" dur="${T}s" repeatCount="indefinite" values="0;0;1;1;0;0" keyTimes="0;${n(a-e)};${a};${b};${n(b+e)};1"/></rect>`);
    }
  };
  body(api);
  return Object.fromEntries(Object.entries(themes).map(([name,c])=>[name,`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 880 ${height}" width="880" height="${height}" role="img" aria-labelledby="t d">
<title id="t">${esc(title)}</title>
<desc id="d">${esc(desc)}</desc>
<style>
text{font-family:${SANS};text-anchor:middle}
.c{font-size:11px;font-weight:500;letter-spacing:.06em;fill:${c.muted};text-anchor:start}
.l{font-size:12.5px;font-weight:600;fill:${c.text}}
.s{font-size:11px;fill:${c.muted}}
.m{font-family:${MONO};font-size:10.5px;fill:${c.muted}}
.k{font-size:11.5px;font-weight:600;fill:${c.terra}}
.f{font-size:13px;fill:${c.muted}}
.n{fill:${c.node};stroke:${c.strong};stroke-width:1.25}
.n.server{stroke:${c.sage};stroke-width:1.75}
.n.opt{stroke-dasharray:5 4}
.n.event{stroke:${c.terra};stroke-opacity:.6}
.e{fill:none;stroke:${c.accent};stroke-opacity:${c.edge};stroke-width:1.4;stroke-linecap:round}
.e.t{stroke:${c.terra};stroke-opacity:.62}
.e.dash{stroke-dasharray:4 5}
.p.a{fill:${c.sage}}.p.t{fill:${c.terra}}
.lit{stroke-width:1.75}
.lit.t{fill:${c.terraSoft};stroke:${c.terra}}
.lit.a{fill:${c.sageSoft};stroke:${c.sage}}
@media (prefers-reduced-motion:reduce){.p,.lit{display:none}}
</style>
<defs>
<radialGradient id="g" cx=".5" cy=".42" r=".62"><stop offset="0" stop-color="${c.glow}"/><stop offset=".74" stop-color="${c.glow}" stop-opacity="0"/></radialGradient>
<marker id="aa" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M1 1.5 7 4 1 6.5" fill="none" stroke="${c.accent}" stroke-opacity="${c.edge+.15}" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></marker>
<marker id="at" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M1 1.5 7 4 1 6.5" fill="none" stroke="${c.terra}" stroke-opacity=".8" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></marker>
</defs>
<rect x=".5" y=".5" width="879" height="${height-1}" rx="16" fill="${c.card}" stroke="${c.border}"/>
<rect x="1" y="1" width="878" height="${height-2}" rx="16" fill="url(#g)"/>
<text class="c" x="24" y="32">${esc(caption.toUpperCase())}</text>
${els.join('\n')}
<path d="M24 ${height-46}H856" stroke="${c.border}"/>
<text class="f" x="440" y="${height-20}">${esc(foot)}</text>
</svg>
`]));
}

const diagrams={
  architecture:diagram({
    title:'How Route Crafter works',
    desc:'The web app and the iPhone app talk to your server; the Apple Watch app talks to the iPhone app. Your server (Node and SQLite) keeps routes, hikes, places and share links. Public providers are asked only for the area you view: the browser loads USGS, OpenStreetMap and Esri map tiles, and the server fetches USDA NAIP aerial photos, AWS Terrarium elevation, the OpenStreetMap walking network and api.weather.gov forecasts. Optional: your own trail service, a lidar tiler, a vector basemap, Recreation.gov permit data and Apple Push.',
    caption:'How Route Crafter works',height:500,T:9,
    foot:'Your library stays on your server. Providers only see requests for the map areas you look at.',
    body(d){
      const P=[['Map tiles','USGS topo and relief, OpenStreetMap, Esri'],['Aerial photos','USDA NAIP via Microsoft Planetary Computer'],['Elevation','AWS Terrarium tiles'],['Walking network','OpenStreetMap API or your Overpass'],['Weather','api.weather.gov']];
      const py=i=>96+48*i;
      // edges
      const web='M184 122H250',phone='M184 212H250',watch='M104 276V238',tiles='M104 96C104 62 150 58 190 58H640C690 58 713 62 713 96';
      d.edge(web);d.edge(phone);d.edge(watch);d.edge(tiles,'t');
      const prov=[1,2,3,4].map(i=>`M440 ${py(i)+20}H570`);prov.forEach(p=>d.edge(p,'t'));
      d.text(412,50,'Map tiles load in the browser','k');
      d.text(505,128,'only the area','k');d.text(505,142,'you view','k');
      // optional services
      d.line('M345 328V352M102 352H778','dash');[102,271,440,609,778].forEach(x=>d.edge(`M${x} 352V372`,'dash'));
      d.text(357,344,'OPTIONAL','c','start');
      // nodes
      d.node(24,96,160,52,['Web app',['in any browser','s']]);
      d.node(24,186,160,52,['iPhone app']);
      d.node(24,276,160,52,['Apple Watch']);
      d.node(250,96,190,232,['Your server',['Node + SQLite','s'],['','s'],['routes, hikes, places,','s'],['share links','s'],['','s'],['token or Tailscale sign-in','s']],{kind:'server'});
      P.forEach(([a,b],i)=>d.node(570,py(i),286,40,[a,[b,'s']]));
      [['Your trail service','TRAILS_URL'],['1 m lidar (USGS 3DEP)','LIDAR_URLS'],['Vector basemap','BASEMAP_URL'],['Recreation.gov (RIDB)','PERMIT_AVAILABILITY'],['Apple Push (APNs)','permit alerts']].forEach(([a,b],i)=>d.node(24+169*i,372,156,52,[a,[b,i<4?'m':'s']],{kind:'opt'}));
      // motion: clients ask the server, the server asks providers
      d.pulse(watch,.4,1.1);d.pulse(phone,1.1,1.9);d.pulse(web,1.1,1.9);d.pulse(tiles,1.1,3.4,'t');
      d.lit(250,96,190,232,1.9,3.1,'a');
      prov.forEach((p,i)=>d.pulse(p,2.3+i*.25,3.4+i*.25,'t'));
      P.forEach((_,i)=>d.lit(570,py(i),286,40,i?3.4+(i-1)*.25:3.4,5.4));
      prov.forEach((p,i)=>d.pulse(`M570 ${py(i+1)+20}H440`,5.4+i*.15,6.4+i*.15));
      d.lit(250,96,190,232,6.4,7.4,'a');
      d.pulse('M250 122H184',7.2,8);d.pulse('M250 212H184',7.2,8);
    }
  }),
  snap:diagram({
    title:'How snap to trail works',
    desc:'You tap two points. Your server gets the walking network for that area from OpenStreetMap or your trail service and caches it, routes along mapped paths with public/routing.js, and returns a snapped route with editable points. If no mapped path is nearby the leg is drawn as a dashed straight line and reported. If the paths do not connect the draft stays unchanged.',
    caption:'How snap to trail works',height:420,T:10,
    foot:'The same routing engine runs in the browser for offline routing. Point Draw is the tool for straight legs you choose.',
    body(d){
      const e0='M154 198H196',up='M256 172C238 152 238 132 256 112',down='M326 112C344 132 344 152 326 172',e3='M386 198H432',e4='M612 198H658';
      const none='M462 224V288',apart='M582 224V288';
      d.edge(e0);d.edge(up);d.edge(down);d.edge(e3);d.edge(e4);d.edge(none,'t');d.edge(apart,'t');
      d.text(348,146,'paths for that area','s','start');
      d.text(450,260,'No mapped path nearby','k','end');d.text(594,260,'Paths do not connect','k','start');
      d.node(24,172,130,52,['You tap','two points']);
      d.node(196,60,190,52,['OpenStreetMap or','your trail service']);
      d.node(196,172,190,52,['Your server gets the','walking network, caches it'],{kind:'server'});
      d.node(432,172,180,52,['Routes along mapped paths',['public/routing.js','m']]);
      d.node(658,172,198,52,['Snapped route with','editable points on the map']);
      d.node(290,288,180,52,['Dashed straight leg,','reported to you'],{kind:'event'});
      d.node(574,288,180,52,['Draft stays','unchanged'],{kind:'event'});
      d.pulse(e0,.4,1);d.lit(196,172,190,52,1,1.6,'a');
      d.pulse(up,1.6,2.3);d.lit(196,60,190,52,2.3,2.9,'a');
      d.pulse(down,2.9,3.6);d.lit(196,172,190,52,3.6,4.2,'a');
      d.pulse(e3,4.2,4.8);d.lit(432,172,180,52,4.8,5.6,'a');
      d.pulse(e4,5.6,6.2);d.lit(658,172,198,52,6.2,7.2,'a');
      d.pulse(none,7.4,8.4,'t');d.pulse(apart,7.4,8.4,'t');
      d.lit(290,288,180,52,8.4,9.5);d.lit(574,288,180,52,8.4,9.5);
    }
  }),
  'permit-alert':diagram({
    title:'How a permit alert reaches you',
    desc:'A saved route has a full entry date. Your server checks Recreation.gov availability every 15 minutes. When a spot opens, the server sends an Apple Push notification to your iPhone, which opens the booking page.',
    caption:'How a permit alert reaches you',height:300,T:9,
    foot:'Optional: PERMIT_AVAILABILITY=on and your own APNs key. One alert per opening.',
    body(d){
      const e0='M164 202H206',up='M264 176C246 156 246 136 264 116',down='M316 116C334 136 334 156 316 176',e3='M374 202H424',e4='M536 202H582',e5='M694 202H740';
      d.edge(e0);d.edge(up);d.edge(down,'t');d.edge(e3,'t');d.edge(e4,'t');d.edge(e5,'t');
      d.text(342,150,'A spot opened','k','start');
      d.node(24,176,140,52,['Saved route,','full entry date']);
      d.node(206,176,168,52,['Your server checks','every 15 min'],{kind:'server'});
      d.node(206,64,168,52,['Recreation.gov','availability']);
      d.node(424,176,112,52,['Apple Push']);
      d.node(582,176,112,52,['Your iPhone']);
      d.node(740,176,116,52,['Booking page']);
      d.pulse(e0,.4,1);d.lit(206,176,168,52,1,1.6,'a');
      d.pulse(up,1.6,2.3);d.lit(206,64,168,52,2.3,3);
      d.pulse(down,3,3.7,'t');d.lit(206,176,168,52,3.7,4.3);
      d.pulse(e3,4.3,4.9,'t');d.lit(424,176,112,52,4.9,5.5);
      d.pulse(e4,5.5,6.1,'t');d.lit(582,176,112,52,6.1,6.7);
      d.pulse(e5,6.7,7.3,'t');d.lit(740,176,116,52,7.3,8.4);
    }
  })
};
for(const [name,v] of Object.entries(diagrams))for(const [theme,svg] of Object.entries(v)){writeFileSync(`${out}/${name}-${theme}.svg`,svg);console.log(name,theme,svg.length);}
