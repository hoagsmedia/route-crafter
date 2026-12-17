import {createHash} from 'node:crypto';
import {recordedSegments} from '../public/bridge.js';
import {distance, pausedMs, withoutGpsSpikes} from '../public/geo.js';
import {defaultPace, gradeBand, terrainSegments, walkingSpeed} from '../public/pace.js';

const bands = Object.keys(defaultPace.factors);
const clamp = (x, low, high) => Math.max(low, Math.min(high, x));
const bins = () => Object.fromEntries(bands.map(key => [key, {observed: 0, expected: 0}]));
const FAST = 2.5, STOPPED = 0.35, SUSTAINED = 120; // m/s and seconds

// Flush at breaks, fast fixes and missing elevations so no fitted grade crosses
// an unobserved stretch. Moving time itself can still use fixes without heights.
function addTerrain(run, evidence) {
  // An isolated vertical GPS spike rises and falls implausibly fast in one
  // fix. Replace its height before a smoothing window spreads the error.
  for (let i = 1; i < run.length - 1; i++) {
    const a = run[i - 1], b = run[i], c = run[i + 1];
    const left = b.altitude - a.altitude, right = c.altitude - b.altitude;
    if (left * right >= 0 || Math.min(Math.abs(left), Math.abs(right)) < 25) continue;
    if (Math.abs(left) / (b.distance-a.distance) > 0.8 && Math.abs(right) / (c.distance-b.distance) > 0.8) {
      b.altitude = a.altitude + (c.altitude-a.altitude) * (b.distance-a.distance) / (c.distance-a.distance);
    }
  }
  const terrain = terrainSegments(run);
  for (const [i, {metres, grade, altitude}] of terrain.entries()) {
    if (Math.abs(grade) > 0.8) continue;
    const bin = evidence[gradeBand(grade)];
    bin.expected += metres * 3.6 / walkingSpeed(grade, altitude);
    bin.observed += run[i + 1].seconds + (i === 0 ? run[0].seconds : 0);
  }
}

// Invalid times split the evidence. Neither the rest window nor the fitted
// terrain may connect fixes across one of those gaps.
function* timedRuns(points, start, end) {
  let run = [], previous;
  for (const p of points) {
    const t = Date.parse(p.time);
    const valid = t >= start && t <= end;
    if (!valid || t <= previous) {
      if (run.length > 1) yield run;
      run = [];
    }
    if (valid) run.push(p);
    previous = t;
  }
  if (run.length > 1) yield run;
}

// Interpolate at the edges of a 50-second window so the rest threshold
// covers the same interval at both sparse and frequent GPS sampling rates.
function* classify(points) {
  const times = points.map(p => Date.parse(p.time));
  function cursor() {
    let i = 1;
    return t => {
      while (times[i] < t) i++;
      const a = points[i - 1], b = points[i], part = (t - times[i - 1]) / (times[i] - times[i - 1]);
      const lngDelta = ((b.lng - a.lng + 540) % 360) - 180;
      return {lat: a.lat + (b.lat - a.lat) * part, lng: a.lng + lngDelta * part};
    };
  }
  const left = cursor(), right = cursor();
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i], seconds = (times[i] - times[i - 1]) / 1000;
    const mid = (times[i] + times[i - 1]) / 2;
    const from = Math.max(times[0], mid - 25000), to = Math.min(times.at(-1), mid + 25000);
    const metres = distance([a,b]);
    const netSpeed = distance([left(from),right(to)]) * 1000 / (to - from);
    const state = metres / seconds > FAST ? 'fast' : netSpeed < STOPPED ? 'stopped' : 'walk';
    yield {a, b, seconds, metres, state};
  }
}

export function measure(activity) {
  const type = activity.activityType ?? activity.sport;
  if (type && !/^(walk(ing)?|hik(e|ing)|trek(king)?|backpacking|mountaineering|on[_ ]foot)$/i.test(type)) return null;
  const start = Date.parse(activity.startedAt), end = Date.parse(activity.endedAt);
  if (!(end > start)) return null;
  const evidence = bins();
  let moving = 0;
  for (const segment of recordedSegments(activity)) {
    for (const fixes of timedRuns(segment, start, end)) {
      let run = [], fastSeconds = 0;
      for (const edge of classify(withoutGpsSpikes(fixes, FAST))) {
        fastSeconds = edge.state === 'fast' ? fastSeconds + edge.seconds : 0;
        if (fastSeconds >= SUSTAINED) return null;
        if (edge.state === 'walk') moving += edge.seconds;
        if (edge.state !== 'walk' || !Number.isFinite(edge.a.altitude) || !Number.isFinite(edge.b.altitude)) {
          if (run.length) addTerrain(run, evidence);
          run = [];
          continue;
        }
        if (!run.length) run.push({distance: 0, altitude: edge.a.altitude, seconds: 0});
        const last = run.at(-1);
        if (edge.metres === 0) last.seconds += edge.seconds;
        else run.push({distance: last.distance + edge.metres, altitude: edge.b.altitude, seconds: edge.seconds});
      }
      addTerrain(run, evidence);
    }
  }
  if (!moving || !bands.some(band => evidence[band].observed > 0)) return null;
  // A filled-in gap has unknown moving time. Keep its recorded terrain
  // evidence but omit that hike from the elapsed/moving ratio.
  const elapsed = activity.assumed?.length ? null : (end - start - pausedMs(activity)) / 1000;
  return {evidence, moving, elapsed};
}

export function fitPace(activities, measureHike = measure) {
  const totals = bins();
  let hikes = 0, elapsed = 0, moving = 0;
  for (const activity of activities) {
    const hike = measureHike(activity);
    if (!hike) continue;
    hikes++;
    if (hike.elapsed !== null) { elapsed += hike.elapsed; moving += hike.moving; }
    for (const band of bands) {
      const {expected, observed} = hike.evidence[band];
      if (!observed) continue;
      // Each hike contributes at most 30 minutes per grade band. A two-hour
      // prior at the default speed limits even one long outlier's influence.
      const weight = Math.min(observed, 30 * 60);
      totals[band].expected += weight * clamp(expected / observed, 0.5, 1.6);
      totals[band].observed += weight;
    }
  }
  if (!hikes) return defaultPace;
  const factors = {};
  for (const band of bands) factors[band] = (7200 + totals[band].expected) / (7200 + totals[band].observed);
  return {source: 'personal', hikes, factors, breakFactor: moving ? clamp(elapsed / moving, 1.05, 1.6) : defaultPace.breakFactor};
}

// Inspect only the version index on library changes. A new document version
// can be a rename or folder move, so compare its measurement inputs first.
// Bounded by the approximate size of what it keeps (each hike's measured result, as JSON), not by a count of people,
// so a busy evening does not refit everyone on every request; the person asked for last is always kept.
export function createPaceCache(listVersions, loadActivity, measureHike = measure, {maxBytes = 32 * 2 ** 20} = {}) {
  const owners = new Map();
  let total = 0;
  return (owner, revision) => {
    const previous = owners.get(owner);
    if (previous) {
      owners.delete(owner);
      owners.set(owner, previous);
      if (previous.revision === revision) return previous.value;
    }
    let bytes = 0;
    const hikes = new Map();
    const value = fitPace(listVersions(owner), ({id, updated}) => {
      let entry = previous?.hikes.get(id);
      if (entry?.updated !== updated) {
        const activity = loadActivity(owner, id);
        const {points, pauses, assumed, startedAt, endedAt} = activity;
        const inputs = JSON.stringify([points, pauses, assumed, startedAt, endedAt, activity.activityType ?? activity.sport]);
        const hash = createHash('sha256').update(inputs).digest('hex');
        const same = entry?.hash === hash, result = same ? entry.result : measureHike(activity);
        entry = {updated, hash, result, bytes: same ? entry.bytes : 200 + (JSON.stringify(result)?.length ?? 0)};
      }
      bytes += entry.bytes;
      hikes.set(id, entry);
      return entry.result;
    });
    if (previous) {owners.delete(owner); total -= previous.bytes;}
    owners.set(owner, {revision, hikes, value, bytes});
    total += bytes;
    for (const [key, entry] of owners) {
      if (total <= maxBytes || owners.size <= 1) break;
      owners.delete(key);
      total -= entry.bytes;
    }
    return value;
  };
}
