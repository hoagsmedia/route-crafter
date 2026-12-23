// Date windows for the dated satellite layers (Sentinel-2), shared by the browser and the server (lib/season-imagery.mjs).
// Hike Season: about 30 days around the hike date, in the three most recent years that window has fully passed, so it
// previews the snow usually on the ground then. Recent: the last 30 days. Windows are snapped (hike dates to the 1st or
// 16th, Recent to the week's Monday) so nearby dates share one cached set of tiles.
const DAY=86400000;
const iso=t=>new Date(t).toISOString().slice(0,10);
const utc=s=>{const m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(s);if(!m)return NaN;const t=Date.UTC(+m[1],m[2]-1,+m[3]);return iso(t)===s?t:NaN;};
const MONTHS=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const short=t=>{const d=new Date(t);return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;};
export const SEASON_HALF=15,RECENT_DAYS=30,SEASON_YEARS=3;

/** The hike date's month and day snapped to the 1st or 16th (the 24th onward goes to the next month's 1st). */
function snapped(year,month,day){return day<=8?Date.UTC(year,month,1):day<=23?Date.UTC(year,month,16):Date.UTC(year,month+1,1);}

/** The Hike Season window for a hike on `planned` (an ISO date or time), seen on `today` (YYYY-MM-DD): its key, the
 *  date ranges searched (newest first) and a short label. */
export function seasonWindow(planned,today){
  const p=new Date(planned),now=utc(today);if(!Number.isFinite(p.getTime())||!Number.isFinite(now))return null;
  const month=p.getUTCMonth(),day=p.getUTCDate();let year=p.getUTCFullYear();
  // Most recent year whose window has fully passed.
  while(snapped(year,month,day)+SEASON_HALF*DAY>=now)year--;
  const c=snapped(year,month,day);
  return parseWindow('season-'+iso(c),today);
}

/** The Recent window seen on `today`: the 30 days before this week's Monday, and this week so far. */
export function recentWindow(today){const now=utc(today);if(!Number.isFinite(now))return null;
  const monday=now-((new Date(now).getUTCDay()+6)%7)*DAY;return parseWindow('recent-'+iso(monday),today);}

/** {kind, key, ranges:[[from,to]] (ISO dates, newest first), label}, or null for a key that is not a valid window on `today`
 *  (a server takes only these, never arbitrary dates). */
export function parseWindow(key,today){
  const m=/^(season|recent)-(\d{4}-\d{2}-\d{2})$/.exec(key||''),now=utc(today);if(!m||!Number.isFinite(now))return null;
  const t=utc(m[2]);if(!Number.isFinite(t))return null;
  if(m[1]==='recent'){
    // A Monday within the last three weeks (a day of slack for clocks either side of midnight).
    if(new Date(t).getUTCDay()!==1||t>now+DAY||t<now-21*DAY)return null;
    return {kind:'recent',key,ranges:[[iso(t-RECENT_DAYS*DAY),iso(t+6*DAY)]],label:'Recent · last 30 days'};}
  const d=new Date(t),year=d.getUTCFullYear();
  if(![1,16].includes(d.getUTCDate())||year<2019||t+SEASON_HALF*DAY>now+DAY)return null;
  const ranges=[];for(let back=0;back<SEASON_YEARS;back++){const c=Date.UTC(year-back,d.getUTCMonth(),d.getUTCDate());ranges.push([iso(c-SEASON_HALF*DAY),iso(c+SEASON_HALF*DAY)]);}
  const [from,to]=ranges[0].map(utc),span=new Date(from).getUTCMonth()===new Date(to).getUTCMonth()?`${short(from)}–${new Date(to).getUTCDate()}`:`${short(from)} – ${short(to)}`;
  return {kind:'season',key,ranges,label:`Typical snow · ${span} · ${year-SEASON_YEARS+1}–${String(year).slice(2)}`};
}
