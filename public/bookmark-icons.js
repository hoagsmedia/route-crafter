// Stored IDs are shared by the picker, map pins and server validator.
export const bookmarkIcons = {
  flag: ['Flag', 'M5 21V3m0 1c5-4 9 4 15 0v9c-6 4-10-4-15 0'],
  camp: ['Campsite', 'm9 3 11 17H3L15 3m-7 17 4-7 4 7'],
  water: ['Water source', 'M12 2c-2 4-7 9-7 13a7 7 0 0 0 14 0c0-4-5-9-7-13ZM8 15a4 4 0 0 0 3 4'],
  view: ['Viewpoint', 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Zm13 0a3 3 0 1 0-6 0 3 3 0 1 0 6 0Z'],
  summit: ['Summit', 'm2 20 10-16 10 16Zm6-10 3 2 2-2 3 2'],
  trailhead: ['Trailhead', 'M4 21V3h14v8H4m3 10 5-7 4 2 4-4M8 8l2-3 3 3'],
  parking: ['Parking', 'M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2Zm4 14V7h4a3 3 0 0 1 0 6H9'],
  junction: ['Trail junction', 'M12 21v-7L5 7m7 7 7-7M4 11V5h6m10 6V5h-6'],
  bridge: ['Bridge', 'M2 15h20M5 20V5m14 15V5M2 8c6 6 14 6 20 0M9 12v3m6-3v3'],
  waterfall: ['Waterfall', 'M2 5h8q4 0 4 4v6M2 9h5q3 0 3 3v4m7-9v5m-3 6 2-2M3 20q3-3 6 0t6 0 6 0'],
  lake: ['Lake', 'm3 12 5-7 4 5 4-7 5 9M3 16q3-2 6 0t6 0 6 0M6 20q3-2 6 0t6 0'],
  spring: ['Spring', 'M12 16V7c0-5 7-5 7 0M9 14V9c0-4-5-4-5 0m14 4 1-2M3 18q3-2 6 0t6 0 6 0'],
  danger: ['Hazard', 'M10.5 4a1.7 1.7 0 0 1 3 0l8 14a1.6 1.6 0 0 1-1.5 2.5H4A1.6 1.6 0 0 1 2.5 18ZM12 9v4m0 3v.3'],
  rockfall: ['Rockfall', 'm2 21 6-9-1-9h5m1 2 3-1 2 3-3 2Zm4 8 2-2 3 2-2 3Zm-6 5 3-2 2 3-4 1Z'],
  crossing: ['River crossing', 'M2 5q3-2 6 0t6 0 7 0M2 19q3-2 6 0t6 0 7 0M3 14l3-2 1 2-3 1Zm7-3 3-2 1 2-3 1Zm7 2 3-2 1 2-3 1Z'],
  shelter: ['Shelter', 'm2 12 10-8 10 8M5 10v11h14V10m-9 11v-7h4v7'],
  toilet: ['Toilet', 'M3 4h5v8H3Zm1 8h17c0 5-4 7-8 7l1 2H8l1-3c-3-1-5-3-5-6Z'],
  picnic: ['Picnic area', 'M5 7h14M9 7 4 21m11-14 5 14M2 14h20'],
  fire: ['Fire ring', 'M12 2c1 5 5 6 4 10l3-3c3 7-1 10-7 10-5 0-8-4-6-8l2 2c0-5 4-7 4-11ZM4 22l6-1m4 0 6 1'],
  wildlife: ['Wildlife', 'M7 17c0-2 2-6 5-6s5 4 5 6c0 4-3 2-5 2s-5 2-5-2ZM3 10c-1-3 2-4 3-1s-2 4-3 1Zm5-5c0-3 3-3 3 0s-3 4-3 0Zm6 0c0-3 3-3 3 0s-3 4-3 0Zm5 5c1-3 4-2 3 1s-4 2-3-1Z'],
  photo: ['Photo spot', 'M3 7h5l2-3h4l2 3h5v13H3Zm13 6a4 4 0 1 0-8 0 4 4 0 1 0 8 0Z'],
  gate: ['Gate', 'M3 21V4m18 17V4M3 7h18M3 17h18M4 16 20 8'],
  signpost: ['Signpost', 'M12 22v-7m0-6V2M5 4h12l4 3-4 3H5Zm13 8H7l-4 3 4 3h11Z'],
  cave: ['Cave', 'm2 20 3-10 5-6 6 2 4 6 2 8h-6l-2-6-3-3-3 4-1 5Z']
};

export const bookmarkIconId = id => typeof id === 'string' && Object.hasOwn(bookmarkIcons,id) ? id : 'flag';

export function bookmarkIcon(id) {
  return `<svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${bookmarkIcons[bookmarkIconId(id)][1]}"/></svg>`;
}

export function bookmarkPin(item) {
  const color = /^#[0-9a-f]{6}$/i.test(item.color) ? item.color : '#274e3c';
  return `<svg class="bookmark-pin" viewBox="0 0 36 44" aria-hidden="true"><path fill="${color}" stroke="white" stroke-width="1.5" d="M18 43C15 37 1 26 1 18a17 17 0 0 1 34 0c0 8-14 19-17 25Z"/><g transform="translate(7 6) scale(.9167)" color="white">${bookmarkIcon(item.icon)}</g></svg>`;
}
