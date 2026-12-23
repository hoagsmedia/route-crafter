// Where the sun stands: its height and compass bearing for a time and place, and a day's first and last light. Worked
// out on the device (the SunCalc formulas, good to about a tenth of a degree), so it needs no connection.
const RAD=Math.PI/180,DAY=864e5,J1970=2440588,J2000=2451545,TILT=RAD*23.4397;
const days=ms=>ms/DAY-.5+J1970-J2000;

/** {elevation, azimuth} in degrees at `ms` (epoch): elevation above a flat horizon, azimuth clockwise from north. */
export function sunPosition(ms,lat,lng){
  const d=days(ms),lw=-lng*RAD,phi=lat*RAD;
  const M=RAD*(357.5291+.98560028*d),L=M+RAD*(1.9148*Math.sin(M)+.02*Math.sin(2*M)+.0003*Math.sin(3*M))+RAD*102.9372+Math.PI;
  const dec=Math.asin(Math.sin(L)*Math.sin(TILT)),ra=Math.atan2(Math.sin(L)*Math.cos(TILT),Math.cos(L));
  const H=RAD*(280.16+360.9856235*d)-lw-ra;
  const elevation=Math.asin(Math.sin(phi)*Math.sin(dec)+Math.cos(phi)*Math.cos(dec)*Math.cos(H));
  const south=Math.atan2(Math.sin(H),Math.cos(H)*Math.sin(phi)-Math.tan(dec)*Math.cos(phi));
  return {elevation:elevation/RAD,azimuth:((south/RAD+180)%360+360)%360};
}

/** The part of a day the sun slider covers, for the solar day around `noon` (epoch ms near local midday): from the
 *  sun `low` degrees below the horizon in the morning to the same in the evening. Where it never gets that low, or
 *  never rises that high, the whole 24 hours. */
export function daylight(noon,lat,lng,low=6){
  // Solar noon: the highest sun within half a day of the given midday.
  let top=noon,best=-90;
  for(let t=noon-DAY/2;t<=noon+DAY/2;t+=DAY/96){const e=sunPosition(t,lat,lng).elevation;if(e>best){best=e;top=t;}}
  const above=t=>sunPosition(t,lat,lng).elevation>-low;
  if(!above(top)||above(top-DAY/2)||above(top+DAY/2))return {from:top-DAY/2,to:top+DAY/2,noon:top};
  const edge=sign=>{let a=0,b=DAY/2;while(b-a>5000){const m=(a+b)/2;if(above(top+sign*m))a=m;else b=m;}return top+sign*a;};
  return {from:edge(-1),to:edge(1),noon:top};
}
