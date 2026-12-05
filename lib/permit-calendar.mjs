// Published local dates. Add a season only after the agency confirms its lottery calendar.
const whitneySource='https://www.fs.usda.gov/r05/inyo/wilderness/mount-whitney';
const inyoSource='https://www.fs.usda.gov/r05/inyo/permits/wilderness-permits';
const schedules={
  whitney:{source:whitneySource,seasons:{2026:[
    ['Lottery opens','02-01'],['Lottery application due','03-01'],['Lottery results','03-15'],
    ['Claim award before','04-21',21],['Unclaimed permits released','04-22',7]
  ]}},
  inyo:{source:inyoSource},'inyo-entry':{source:inyoSource}
};
const zone='America/Los_Angeles',checked='2026-11-22',day=86400000;
export const validEntryDate=s=>typeof s==='string'&&/^[1-9]\d{3}-\d\d-\d\d$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s;
const isoDate=ms=>new Date(ms).toISOString().slice(0,10);
// The published timed events are after the DST transition hour. Read the Pacific offset at local daytime.
const offset=new Intl.DateTimeFormat('en',{timeZone:zone,timeZoneName:'longOffset'});
function instant(date,hour){const milliseconds=Date.parse(date),part=offset.formatToParts(milliseconds+18*3600000).find(p=>p.type==='timeZoneName');
  const hours=Number(part.value.slice(3,6));return new Date(milliseconds+(hour-hours)*3600000).toISOString();}
export function permitCalendar(program,entryDate,overnight){
  const rules=schedules[program];if(!rules||!validEntryDate(entryDate))return null;
  const deadlines=[],year=entryDate.slice(0,4),md=entryDate.slice(5),quota=md>='05-01'&&md<='11-01',entry=Date.parse(entryDate);
  const before=days=>isoDate(entry-days*day);
  const add=(label,date,hour)=>deadlines.push({label,date,...(hour!=null?{at:instant(date,hour)}:{})});
  let note='';
  if(!quota)add('Winter reservations open',before(14));
  else if(program==='whitney'){
    const season=rules.seasons[year];
    if(season)for(const [label,md,hour] of season)add(label,year+'-'+md,hour);
    else note='Lottery, claim and release dates have not been verified for '+year+'. Check the published schedule.';
  }else{
    const prefix=program==='inyo-entry'?'If your entry is under quota · ':'';
    const month=new Date(entry);month.setUTCDate(1);month.setUTCMonth(month.getUTCMonth()-6);
    const advance=isoDate(month).slice(0,8)+entryDate.slice(8);
    if(validEntryDate(advance))add(prefix+'Six-month quota release',advance,7);
    else note='Check the six-month release with Recreation.gov. The release month has no matching day.';
    add(prefix+'Two-week quota release',before(14),7);
  }
  add('Printing opens',before(7));
  add('Print before',before(overnight?0:1),overnight?10:12);
  return {zone,source:rules.source,checked,note,deadlines};
}
