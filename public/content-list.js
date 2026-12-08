// Hikes use the recorded start, even when an older hike has just synced or been renamed.
export function contentList(items,{folder='',search='',sort='date',activity=false}={}){
  const query=search.trim().toLocaleLowerCase();
  const shown=items.filter(item=>(!folder||item.folder===folder)&&
    (!query||[item.name,item.notes].some(value=>value?.toLocaleLowerCase().includes(query))));
  const date=item=>Date.parse(activity?item.startedAt:item.updatedAt)||0;
  // Local conflict copies have no saved timestamp. Keep unfinished routes in their original order.
  const pinned=item=>!activity&&(!!item.draft||!item.updatedAt);
  const distance=item=>Number.isFinite(item.distance)?item.distance:-1;
  return shown.sort((a,b)=>{
    if(pinned(a)||pinned(b))return Number(pinned(b))-Number(pinned(a));
    if(sort==='distance')return distance(b)-distance(a);
    if(sort==='name')return (a.name||'').localeCompare(b.name||'',undefined,{numeric:true,sensitivity:'base'});
    return date(b)-date(a);
  });
}

const titleDates=['short','medium','long'].map(dateStyle=>new Intl.DateTimeFormat(undefined,{dateStyle}));
const words=text=>text.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();

export function listDate(name,when){
  if(!when)return '';
  const date=new Date(when);if(!Number.isFinite(+date))return '';
  const display=date.toLocaleDateString(),title=' '+words(name||'')+' ';
  const iso=[date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');
  const dates=[display,iso,...titleDates.map(format=>format.format(date))];
  if(dates.some(value=>title.includes(' '+words(value)+' ')))return '';
  // A short local date can stand alone in the title, e.g. “Lake hike 11/28”.
  const short=date.toLocaleDateString(undefined,{month:'numeric',day:'numeric'});
  const numericDates=(name||'').match(/\b\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?\b/g)||[];
  return numericDates.includes(short)?'':display;
}

export function waypointCount(checkpoints){
  const n=checkpoints?.length;
  return n?n+' waypoint'+(n===1?'':'s'):'';
}
