// The temperature layer's colour and freezing-line maths (°F throughout, as the server answers). No DOM: unit-tested.
export const FREEZING=32,MIN_SPAN=3.6;// the Auto scale never stretches less than 2 °C across its whole range
// 0 at the coldest ground in view, 1 at the warmest.
export const normalise=(t,min,max)=>Math.max(0,Math.min(1,(t-min)/Math.max(max-min,MIN_SPAN)));
// Auto scale: cold blue and warm red at about 20 %, fading to about 2 % mid-range so the map shows through.
const COLD=[0x4a,0x90,0xd9],WARM=[0xe6,0x6c,0x55];
export function autoColor(t){return [...(t<.5?COLD:WARM),Math.round((.02+.18*Math.abs(2*t-1))*255)];}
// Whole degrees, widened outwards: small pans keep the same scale, so tiles are not recoloured needlessly.
export const autoScale=(min,max)=>Number.isFinite(min)&&Number.isFinite(max)?{min:Math.floor(min),max:Math.ceil(max)}:null;
// The elevation (m) where a column of air that is `seaLevelF` at sea level reaches freezing under the lapse rate;
// drawn only when freezing lies strictly inside the range in view. Rounded to 10 m: a steady contour, not a jittery one.
export function freezingElevation(min,max,seaLevelF,lapseFPerMeter){
  if(!(min<FREEZING&&max>FREEZING)||!Number.isFinite(seaLevelF)||!(lapseFPerMeter>0))return null;
  const z=Math.round((seaLevelF-FREEZING)/lapseFPerMeter/10)*10;
  return z>0&&z<9000?z:null;
}
// The line drawn moves only when the new level is 30 m or more from it (or appears or goes): a pan that nudges the view's
// average by 10 m does not rebuild its source.
export const freezingShift=(drawn,next)=>drawn==null||next==null||Math.abs(next-drawn)>=30?next:drawn;
export const rangeText=(min,max,format)=>format(min)+' to '+format(max);
