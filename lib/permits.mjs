import {entranceOK} from './permit-availability.mjs';
import {permitBookingUrl} from './recgov-links.mjs';
import {permitCalendar,validEntryDate} from './permit-calendar.mjs';
// The permit check: from a planned route (on the server; it is never sent anywhere), which permits it likely needs.
// - Each wilderness area it enters (lib/wilderness.mjs), with who manages it and where to read its rules.
// - Its entry trailhead: the Recreation.gov wilderness entry point nearest the route's start (lib/recgov.mjs), with a
//   direct link to that permit on Recreation.gov.
// - Special quota zones Recreation.gov does not describe as places (ZONES below).
// Recreation.gov has no machine-readable rule for when a permit is needed, so "needed" is said only where the rule is
// known for the zone and approach below. A nearby entrance alone cannot establish a wilderness rule.
// Everything else is "check", with the agency's page.

// The Mt Whitney Zone (Inyo National Forest), approximately: the main Mt Whitney Trail from Lone Pine Lake to the summit,
// and the North Fork of Lone Pine Creek (the Mountaineer's Route) to the summit. A route passing within 400 m of these
// lines is taken to enter it. Points are OpenStreetMap's (checked 2026-11-20): Lone Pine Lake, Outpost Camp, Trail Camp,
// Trail Crest, the John Muir Trail junction, the summit; the North Fork from its trail, Lower and Upper Boy Scout Lakes,
// Iceberg Lake.
const booking=permitBookingUrl;
const whitney=booking('445860'),inyo=booking('233262');
const classic={id:'whitney-overnight',permit:'Mt Whitney Trail overnight permit',trail:'Mt Whitney Trail',entrance:'JM35',url:whitney,program:'whitney',match:/\bJM35\b|whitney trail/i};
const north={id:'inyo-jm34',permit:'Inyo Wilderness overnight permit',url:inyo,program:'inyo',trail:'North Fork of Lone Pine Creek (JM34)',entrance:'JM34',match:/\bJM34\b|north fork (?:of )?lone pine/i};
const ZONES=[{id:'mt-whitney-zone',name:'Mt Whitney Zone',radius:400,portal:{lat:36.5869,lng:-118.2400},area:'John Muir Wilderness',
  day:{id:'whitney-day',permit:'Mt Whitney Zone day-use permit',url:whitney,program:'whitney'},
  approaches:[{rule:classic,line:[[36.5764,-118.2483],[36.5713,-118.2588],[36.5631,-118.2785],[36.5593,-118.2916],[36.5636,-118.2935],[36.5786,-118.2921]]},
    {rule:north,line:[[36.5843,-118.2600],[36.5820,-118.2735],[36.5819,-118.2855],[36.5786,-118.2921]]}]
    .map(a=>{const line=a.line.map(([lat,lng])=>({lat,lng}));return {...a,line,inbound:line.slice(0,-1)};})}];
const AGENCY={FS:'U.S. Forest Service',NPS:'National Park Service',BLM:'Bureau of Land Management',FWS:'U.S. Fish and Wildlife Service'};
// Metres between points, and from a point to a segment (flat projection: fine at these distances).
const M=111320,flat=(p,lat0)=>({x:p.lng*M*Math.cos(lat0*Math.PI/180),y:p.lat*M});
function toSegment(p,a,b){const o=flat(p,p.lat),u=flat(a,p.lat),v=flat(b,p.lat),dx=v.x-u.x,dy=v.y-u.y,l=dx*dx+dy*dy,t=l?Math.max(0,Math.min(1,((o.x-u.x)*dx+(o.y-u.y)*dy)/l)):0;
  return Math.hypot(o.x-(u.x+t*dx),o.y-(u.y+t*dy));}
const metres=(a,b)=>toSegment(a,b,b);
// Points at most ~150 m apart (a sparse straight line still passes through what lies between its points), capped.
function densify(points,max=20000){const out=[];for(let i=0;i<points.length;i++){const p=points[i];if(i){const q=points[i-1],n=Math.min(200,Math.floor(metres(q,p)/150));
    for(let k=1;k<=n;k++)out.push({lat:q.lat+(p.lat-q.lat)*k/(n+1),lng:q.lng+(p.lng-q.lng)*k/(n+1)});}out.push(p);}
  if(out.length<=max)return out;const k=Math.ceil(out.length/max);return out.filter((_,i)=>i%k===0||i===out.length-1);}

export function permitFields(v){
  if(v.entryDate!=null&&v.entryDate!==''&&!validEntryDate(v.entryDate))throw Error('Invalid permit entry date.');
  if(v.permitEntry!=null&&v.permitEntry!==''&&!(typeof v.permitEntry==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(v.permitEntry)))throw Error('Invalid permit entry trailhead.');
  return {...(v.entryDate?{entryDate:v.entryDate}:{}),...(v.permitEntry?{permitEntry:v.permitEntry}:{})};
}
function entrances(start,recgov,nearby){
  let records,available;
  if(nearby?.available){
    records=nearby.entrances.map(e=>({id:e.id,kind:'permit-entrance',name:e.name,code:e.code,type:e.type,lat:e.lat,lng:e.lng,
      permit:e.facilityName,url:e.bookingUrl,description:e.description,activities:[],metres:Math.round(e.distanceKm*1000)}));available=true;
  }else{
    const pad=.03,dx=pad/Math.max(.1,Math.cos(start.lat*Math.PI/180));
    try{const r=recgov.within([Math.max(-180,start.lng-dx),start.lat-pad,Math.min(180,start.lng+dx),start.lat+pad],'permit-entrance');
      records=r.points.map(p=>({...p,metres:Math.round(metres(start,p))}));available=r.available!==false;}catch{return {available:false,choices:[]};}
  }
  return {available,choices:records.filter(p=>p.metres<=3000&&p.id&&/entry|trailhead|overnight/i.test(p.type)&&
    (/wilderness|enchantment/i.test(p.permit)||p.url===whitney)&&!/\(OLD\)/i.test(p.permit)&&!/exit|day[ -]use/i.test(p.name+' '+p.type))};
}
const nearLine=(p,line,radius)=>line.some((q,i)=>i&&toSegment(p,line[i-1],q)<=radius);
// entrance: Recreation.gov's code for the entrance (JM39), which live availability is counted by.
function entryRule(entry,overnight){return entry&&{id:'entry-'+entry.id+(overnight?'-overnight':'-day'),permit:entry.permit,url:entry.url,trail:entry.name,entrance:[entry.code,entry.name].find(entranceOK),
  program:overnight&&entry.url===inyo?'inyo-entry':null};}

// A permit identity includes its entry and use type. Several reasons can call for the same permit.
export function permitCheck(input,{wilderness,recgov,nearby}){
  const {points,overnight}=input,{entryDate,permitEntry}=permitFields(input),start=points[0],path=densify(points);
  const {choices,available}=entrances(start,recgov,nearby);
  const zones=ZONES.filter(z=>path.some(p=>z.approaches.some(a=>nearLine(p,a.line,z.radius))));
  // The two Portal trails share a parking area. Keep their choices stable across RIDB refreshes.
  for(const z of zones){const d=metres(start,z.portal);if(d>3000)continue;
    for(const {rule} of z.approaches){
      const index=choices.findIndex(e=>rule.match.test(e.name+' '+(e.code||'')));
      const e=choices[index]||{kind:'permit-entrance',...z.portal,metres:Math.round(d)};
      const option={...e,id:rule.id,ridbId:e.id,name:rule.trail,code:rule.entrance,permit:rule.permit,url:rule.url};
      if(index<0)choices.push(option);else choices[index]=option;
    }
  }
  choices.sort((a,b)=>a.metres-b.metres||a.id.localeCompare(b.id));
  const chosen=permitEntry&&choices.find(e=>e.id===permitEntry||e.ridbId===permitEntry);
  let entry=chosen||choices[0]||null,via=entryRule(entry,overnight);
  const actions=new Map(),covered=new Map();
  function add(rule,reason,need){
    let item=actions.get(rule.id);
    if(!item){item={id:rule.id,permit:rule.permit,url:rule.url,trail:rule.trail,...(rule.entrance?{entrance:rule.entrance}:{}),kind:reason.kind,title:reason.title,why:reason.why,need,reasons:[],
      calendar:permitCalendar(rule.program,entryDate,overnight)};actions.set(rule.id,item);}
    item.reasons.push(reason);if(need==='needed')item.need=need;
  }
  for(const z of zones){
    let approach;
    for(const p of path){approach=z.approaches.find(a=>nearLine(p,a.inbound,z.radius));if(approach)break;}
    // Both Portal trails start together. Use the outbound geometry before considering the closest RIDB pin.
    const portalDistance=metres(start,z.portal),explicit=chosen&&portalDistance<=3000&&z.approaches.find(a=>a.rule.id===chosen.id||a.rule.match.test(chosen.name+' '+(chosen.code||'')));
    const atTrail=entry&&!z.approaches.some(a=>a.rule.id===entry.id)&&entry.metres+z.radius<portalDistance;
    const fromApproach=approach&&!atTrail&&(portalDistance<=3000||metres(start,approach.line[0])<=3000);
    const inbound=explicit?.rule||(!chosen&&fromApproach?approach.rule:null);
    if(inbound){
      entry=chosen||choices.find(e=>e.id===inbound.id||inbound.match.test(e.name+' '+(e.code||'')))||null;
      via=overnight?inbound:entryRule(entry,false);
    }else if(!chosen&&z.approaches.some(a=>a.rule.id===entry?.id)){entry=null;via=null;}
    const rule=overnight?via:z.day;
    // Recreation.gov program 445860 requires a permit in every season. Only the named overnight approaches
    // establish which overnight permit covers the zone. A nearby pin cannot establish that relationship.
    const verified=(!overnight||!!inbound)&&(!permitEntry||!!chosen);
    if(!rule){add({id:z.id,permit:'Verify your wilderness entry permit',url:'https://www.fs.usda.gov/r05/inyo/permits/wilderness-permits'},{kind:'zone',title:z.name,
      why:'Confirm Whitney Zone coverage with the agency issuing your overnight entry permit.'},'check');continue;}
    let why=overnight?'Your overnight entry permit must cover the Mt Whitney Zone.':'A day-use permit is required in the Mt Whitney Zone.';
    if(overnight&&rule.url===inyo)why+=' If descending via Trail Crest to Whitney Portal, reserve the Trail Crest exit with your entry.';
    add(rule,{kind:'zone',title:z.name,why:verified?why:'Check with the agency whether this entry permit covers your trip through the Mt Whitney Zone.'},verified?'needed':'check');
    if(verified&&inbound)covered.set(z.area,rule);
  }
  for(const [index,a] of wilderness.along(path).entries()){
    const who=AGENCY[a.agency]||a.agency||'the managing agency',cover=covered.get(a.name),rule=cover||(!index&&via&&actions.get(via.id)?.need!=='needed'&&via);
    const need=cover?'needed':'check';
    const why=cover?'This permit also covers your continuous trip in '+a.name+'.':
      (overnight?'Check overnight entry requirements':'Check day-use requirements')+' for '+a.name+' with '+who+'.';
    add(rule||{id:'area-'+(a.id||a.name),permit:a.name,url:a.url},{kind:'wilderness',title:a.name,why,info:a.url},need);
  }
  return {items:[...actions.values()],entry,choices,entryMissing:!!permitEntry&&!chosen,overnight:!!overnight,sources:{wilderness:wilderness.available,recgov:available}};
}
