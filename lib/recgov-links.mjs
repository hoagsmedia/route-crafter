// A Recreation.gov permit's booking grid (Detailed Availability): entry dates down the side, entrances across, one tap
// from buying. Its landing page (/permits/{id}) needs another step to reach it. Recreation.gov documents no way to pick
// the entrance or date in the link, so the planner names both beside it.
export const permitBookingUrl=id=>(typeof id==='string'||Number.isSafeInteger(id))&&/^\d{1,12}$/.test(id)?`https://www.recreation.gov/permits/${encodeURIComponent(id)}/registration/detailed-availability`:'';
