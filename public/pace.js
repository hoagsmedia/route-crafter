// Tobler's grade curve, calibrated for a full trail day. Grade is rise/run,
// elevation and horizontal distance are metres, and speeds are km/h.
const PEAK_KMH = 4.8;
const ALTITUDE_THRESHOLD = 3000;
const ALTITUDE_PENALTY = 0.08; // 8% more moving time per 1,000 m above the threshold
const GRADE_WINDOW = 50;
const BAND_EDGE = 0.025, BLEND_WIDTH = 0.04;
export const defaultPace = Object.freeze({
  source: 'default', hikes: 0, factors: Object.freeze({downhill: 1, flat: 1, uphill: 1}), breakFactor: 1.17
});

export const gradeBand = grade => grade < -BAND_EDGE ? 'downhill' : grade > BAND_EDGE ? 'uphill' : 'flat';
export const altitudeFactor = altitude => 1 / (1 + ALTITUDE_PENALTY * Math.max(0, altitude - ALTITUDE_THRESHOLD) / 1000);
export function walkingSpeed(grade, altitude = 0, pace = defaultPace) {
  const slope = Math.max(-1, Math.min(1, grade)); // bound near-vertical DEM artefacts
  const blend = Math.max(0, Math.min(1, 0.5 + (Math.abs(slope) - BAND_EDGE) / BLEND_WIDTH));
  const {flat, downhill, uphill} = pace.factors;
  const factor = flat + blend * ((slope < 0 ? downhill : uphill) - flat);
  return PEAK_KMH * Math.exp(-3.5 * Math.abs(slope + 0.05)) * altitudeFactor(altitude) * factor;
}

// Average height by metres of trail, so a cluster of close fixes gets the
// same weight as a sparsely sampled stretch. Integrate the linear profile
// once. Each edge of a moving window then advances in O(n) over the track.
export function terrainSegments(samples) {
  if (samples.length < 2) return [];
  const first = samples[0].distance, last = samples.at(-1).distance;
  const radius = Math.min(GRADE_WINDOW, (last - first) / 2);
  const area = [0];
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i];
    area.push(area[i - 1] + (b.altitude + a.altitude) / 2 * (b.distance - a.distance));
  }
  function integral() {
    let i = 1;
    return d => {
      while (i < samples.length - 1 && samples[i].distance < d) i++;
      const a = samples[i - 1], b = samples[i], offset = d - a.distance;
      const rise = (b.altitude - a.altitude) * offset / (b.distance - a.distance);
      return area[i - 1] + (a.altitude + rise / 2) * offset;
    };
  }
  function movingAverage() {
    const leftArea = integral(), rightArea = integral();
    return d => {
      const left = Math.max(first, d - radius), right = Math.min(last, d + radius);
      return {distance: (left + right) / 2, altitude: (rightArea(right) - leftArea(left)) / (right - left)};
    };
  }
  const before = movingAverage(), after = movingAverage(), segments = [];
  for (let i = 1; i < samples.length; i++) {
    const start = samples[i - 1].distance, end = samples[i].distance, mid = (start + end) / 2;
    const a = before(Math.max(first, Math.min(start, mid - GRADE_WINDOW / 2)));
    const b = after(Math.min(last, Math.max(end, mid + GRADE_WINDOW / 2)));
    // Near an endpoint, use the centres of the clipped windows. This
    // preserves a steady climb even on a route shorter than the window.
    const grade = (b.altitude - a.altitude) / (b.distance - a.distance);
    segments.push({metres: end - start, grade, altitude: a.altitude + grade * (mid - a.distance)});
  }
  return segments;
}

// Scale a thinned DEM profile to the actual route distance before computing
// grades. Keep cumulative trail time for interpolating waypoint arrivals.
export function profileEffort(samples, total = samples?.at(-1)?.distance, pace = defaultPace, flat = false) {
  if (!(total > 0) || !(samples?.at(-1)?.distance > 0) || samples[0].distance !== 0) return null;
  const scale = total / samples.at(-1).distance, points = [];
  let lastDistance = 0;
  for (const p of samples) {
    const d = p.distance === samples.at(-1).distance ? total : p.distance * scale;
    if (!Number.isFinite(d) || d < lastDistance) return null;
    lastDistance = d;
    if (Number.isFinite(p.altitude) && d !== points.at(-1)?.distance) points.push({distance: d, altitude: p.altitude});
  }
  // The smoothed profile interpolates between retained heights. Extend the
  // nearest known height over missing samples at either end.
  if (!points.length && !flat) return null;
  if (points[0]?.distance !== 0) points.unshift({distance: 0, altitude: points[0]?.altitude ?? 0});
  if (points.at(-1).distance < total) points.push({distance: total, altitude: points.at(-1).altitude});
  let movingMinutes = 0;
  const trailMs = [0];
  for (const {metres, grade, altitude} of terrainSegments(points)) {
    movingMinutes += metres * 0.06 / walkingSpeed(flat ? 0 : grade, altitude, pace);
    trailMs.push(movingMinutes * pace.breakFactor * 60000);
  }
  return {distances: points.map(p => p.distance), trailMs, movingMinutes, trailMinutes: movingMinutes * pace.breakFactor};
}
