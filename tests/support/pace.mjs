import {walkingSpeed} from '../../public/pace.js';

export const metresPerDegree = 6371000 * Math.PI / 180;
export const instant = seconds => new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString();
export function track(grade, multiplier = 1, steps = 240) {
  const speed = walkingSpeed(grade, 100) * multiplier / 3.6;
  const points = Array.from({length: steps + 1}, (_, i) => ({
    lat: 0, lng: i * 10 / metresPerDegree, altitude: 100 + grade * 10 * i, time: instant(i * 10 / speed)
  }));
  return {name: 'Recorded hike', points, startedAt: points[0].time, endedAt: points.at(-1).time};
}
