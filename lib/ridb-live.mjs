import { permitBookingUrl } from './recgov-links.mjs';
// Local permit search and demand. The only upstream request is for a known public entrance ID.
import { createReadStream, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { distance } from '../public/geo.js';

const tables = ['PermitEntrances', 'PermitEntranceAttributes', 'PermitEntranceZones', 'Facilities'];
const dayMs = 86400000, ttl = 6 * 3600000, failureTtl = 10 * 60000;
const number = value => value == null || String(value).trim() === '' ? NaN : Number(value);
const publicId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
const dateValid = s => /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) &&
  new Date(s).toISOString().slice(0, 10) === s;

function text(value, cap = 240) {
  const named = {amp:'&', lt:'<', gt:'>', quot:'"', apos:"'", nbsp:' ', ndash:'–', mdash:'—', rsquo:'’'};
  return String(value ?? '').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&(\w+|#x[\da-f]+|#\d+);/gi, (original, key) => {
      if (!key.startsWith('#')) return Object.hasOwn(named, key.toLowerCase()) ? named[key.toLowerCase()] : original;
      const n = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' ';
    }).replace(/\s+/g, ' ').trim().slice(0, cap);
}

function normalize(row, facilityName, attributes, zones) {
  const facilityId = String(row.FacilityID ?? '');
  const lat = number(row.Latitude), lng = number(row.Longitude);
  const located = Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat !== 0 || lng !== 0);
  return {id: String(row.PermitEntranceID), name: text(row.PermitEntranceName), code: text(row.PermitEntranceCode),
    description:text(row.PermitEntranceDescription,360),type: text(row.PermitEntranceType), district: text(row.District), town: text(row.Town),
    lat: located ? lat : null, lng: located ? lng : null,
    facilityId, facilityName, bookingUrl: publicId(facilityId) ? permitBookingUrl(facilityId) : '',
    attributes: attributes.map(a => ({name: text(a.AttributeName), value: text(a.AttributeValue, 600)}))
      .filter(a => a.name && a.value),
    zones: zones.map(z => ({id: text(z.PermitEntranceZoneID), name: text(z.Zone ?? z.ZoneName)})),
    lastUpdated: text(row.LastUpdatedDate)};
}

// Facilities is much larger than the permit tables. Parse one RECDATA object at
// a time, retaining only names referenced by a permit. Strings may span chunks.
async function facilityNames(file, wanted) {
  const names = new Map();
  let prefix = '', started = false, tail = false, suffix = '', expectingRow = true;
  let depth = 0, quoted = false, escaped = false, record = '';
  for await (let chunk of createReadStream(file, {encoding: 'utf8'})) {
    if (!started) {
      prefix += chunk;
      const header = /^\s*\{\s*"RECDATA"\s*:\s*\[/.exec(prefix);
      if (!header) {
        if (prefix.length > 65536) throw Error('Invalid Facilities export.');
        continue;
      }
      chunk = prefix.slice(header[0].length);
      prefix = '';
      started = true;
    }
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (tail) { suffix += chunk.slice(i); break; }
      const c = chunk[i];
      if (!depth) {
        if (/\s/.test(c)) continue;
        if (c === ']') { tail = true; continue; }
        if (c === ',' && !expectingRow) { expectingRow = true; continue; }
        if (c !== '{' || !expectingRow) throw Error('Invalid Facilities record.');
        start = i;
        depth = 1;
      } else if (quoted) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        const row = JSON.parse(record + chunk.slice(start, i + 1));
        const id = String(row.FacilityID);
        if (wanted.has(id)) names.set(id, text(row.FacilityName));
        record = '';
        expectingRow = false;
      }
    }
    if (depth) record += chunk.slice(start);
  }
  // After the list: the end of the file, possibly with more keys first (the real export adds "METADATA").
  let complete = false;
  try { JSON.parse('{"RECDATA":[]' + suffix); complete = true; } catch {}
  if (!tail || !complete) throw Error('Incomplete Facilities export.');
  return names;
}

function byEntrance(rows) {
  const grouped = new Map();
  for (const row of rows) {
    const id = String(row.PermitEntranceID ?? row.EntityID);
    if (!grouped.has(id)) grouped.set(id, []);
    grouped.get(id).push(row);
  }
  return grouped;
}

export class RidbPermits {
  constructor(dir, cache, {key = '', fetcher = fetch, now = Date.now} = {}) {
    this.dir = dir;
    this.files = tables.map(name => join(dir, 'raw', name + '_API_v1.json'));
    this.cache = cache;
    this.key = key;
    this.fetcher = fetcher;
    this.now = now;
    this.entries = new Map();
    this.pending = new Map();
    this.nextLive = 0;
    this.retryAt = 0;
    this.backoff = 1000;
    cache.exec('CREATE TABLE IF NOT EXISTS ridb_entrances(id TEXT PRIMARY KEY, fetched INTEGER, body TEXT)');
  }

  version() {
    return this.files.map(file => {
      const s = statSync(file);
      return s.ino + '/' + s.mtimeMs + '/' + s.size;
    }).join(',');
  }

  async load() {
    if (this.loading) return this.loading;
    let version;
    try { version = this.version(); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    if (version === this.versionRead || (version === this.failed?.version && this.now() < this.failed.until)) return;
    this.loading = this.readExport(version).finally(() => { this.loading = null; });
    return this.loading;
  }

  async readExport(version) {
    try {
      const [rows, attrs, zones] = await Promise.all(this.files.slice(0, 3).map(async file => {
        const records = JSON.parse(await readFile(file, 'utf8')).RECDATA;
        if (!Array.isArray(records)) throw Error('Invalid permit export.');
        return records;
      }));
      const names = await facilityNames(this.files[3], new Set(rows.map(r => String(r.FacilityID))));
      const attributes = byEntrance(attrs), byZone = byEntrance(zones), entries = new Map();
      for (const row of rows) {
        const id = String(row.PermitEntranceID ?? '');
        if (publicId(id)) entries.set(id, normalize(row, names.get(String(row.FacilityID)) ?? '',
          attributes.get(id) ?? [], byZone.get(id) ?? []));
      }
      if (this.version() !== version) return; // An exchange raced these reads. Retry on the next request.
      this.exportTime = Math.min(...this.files.map(file=>statSync(file).mtimeMs));
      this.entries = entries;
      this.available = [...entries.values()].some(e => e.lat != null);
      this.versionRead = version;
    } catch {
      // A read that failed (a file being replaced, a passing I/O error) is tried again a minute later, not only after the files change.
      console.error('Could not load the RIDB permit export. Keeping the last complete index.');
      this.failed = {version, until: this.now() + 60000};
    }
  }

  async nearby(query) {
    const lat = number(query.get('lat')), lng = number(query.get('lng')), radius = number(query.get('radius') ?? 25);
    if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && radius > 0 && radius <= 100))
      throw Error('Supply valid coordinates and a radius up to 100 km.');
    await this.load();
    const hits = [];
    for (const entry of this.entries.values()) {
      if (entry.lat == null) continue;
      const km = distance([{lat,lng}, entry]) / 1000;
      if (km <= radius) hits.push({...entry, distanceKm: km});
    }
    hits.sort((a,b) => a.distanceKm - b.distanceKm || a.id.localeCompare(b.id));
    return {source:'export', available:!!this.available, truncated:hits.length > 200, entrances:hits.slice(0, 200)};
  }

  async detail(id) {
    await this.load();
    const local = this.entries.get(id);
    if (!local) throw Object.assign(Error('Unknown permit entrance.'), {status:404});
    const fallback = {...local, source:'export'};
    if (!this.key || this.now() < this.retryAt) return fallback;
    try {
      const checked = statSync(join(this.dir, 'export-checked.json'), {throwIfNoEntry:false})?.mtimeMs ?? this.exportTime;
      const age = this.now() - Math.floor(checked); // Match Date.now()'s whole milliseconds.
      if (age >= 0 && age < dayMs) return fallback;
      const cached = this.cache.prepare('SELECT body,fetched FROM ridb_entrances WHERE id=?').get(id);
      if (cached && this.now() - cached.fetched < (cached.body === null ? failureTtl : ttl))
        return cached.body === null ? fallback : {...JSON.parse(cached.body), source:'cache'};
      if (this.pending.has(id)) return await this.pending.get(id);
      // Leave ample headroom for the nightly importer under the shared key's limit.
      const now = this.now(), start = Math.max(now, this.nextLive);
      if (start - now > 2000) return fallback;
      this.nextLive = start + 200;
      const request = sleep(start - now).then(() => this.now() < this.retryAt ? fallback : this.live(id, local)).catch(() => {
        this.cache.prepare('INSERT OR REPLACE INTO ridb_entrances(id,fetched,body) VALUES(?,?,NULL)').run(id, this.now());
        return fallback;
      }).finally(() => this.pending.delete(id));
      this.pending.set(id, request);
      return await request;
    } catch { return fallback; }
  }

  deferLive(retry) {
    const now = this.now();
    const until = retry && (/^\d+$/.test(retry) ? now + Number(retry)*1000 : Date.parse(retry));
    this.retryAt = Math.max(this.retryAt, Number.isFinite(until) && until > now ? until : now + this.backoff);
    this.backoff = Math.min(60000, this.backoff * 2);
  }

  async live(id, local) {
    let res;
    try {
      res = await this.fetcher('https://ridb.recreation.gov/api/v1/permitentrances/' + id,
        {headers:{apikey:this.key}, redirect:'error', signal:AbortSignal.timeout(5000)});
    } catch (error) { this.deferLive(null); throw error; }
    if (!res.ok) {
      const retry = res.headers.get('retry-after');
      if (retry || res.status === 429 || res.status >= 500) this.deferLive(retry);
      await res.body?.cancel(); throw Error('RIDB lookup failed.');
    }
    this.backoff = 1000;
    const body = await res.json();
    const rows = Array.isArray(body) ? body : Array.isArray(body?.RECDATA) ? body.RECDATA : [body];
    if (rows.length !== 1) throw Error('Expected one live entrance.');
    const [row] = rows;
    if (String(row?.PermitEntranceID) !== id || !row.PermitEntranceName ||
        !publicId(String(row.FacilityID ?? '')) || !Array.isArray(row.ATTRIBUTES) || !Array.isArray(row.ZONES))
      throw Error('Invalid live entrance.');
    const record = normalize(row, String(row.FacilityID) === local.facilityId ? local.facilityName : text(row.FacilityName),
      row.ATTRIBUTES, row.ZONES);
    this.cache.prepare('INSERT OR REPLACE INTO ridb_entrances VALUES(?,?,?)').run(id, this.now(), JSON.stringify(record));
    return {...record, source:'live'};
  }

  demand(query, maxDays = 120) {
    const facility = query.get('facility'), from = query.get('from'), to = query.get('to');
    if (!publicId(facility) || !dateValid(from) || !dateValid(to) || to < from || Date.parse(to)-Date.parse(from) >= maxDays*dayMs)
      throw Error(`Supply a facility and an inclusive date range of 1–${maxDays} days.`);
    const file = join(this.dir, 'demand.sqlite');
    const empty = {available:false, latestWithData:null, lastPulled:null, days:[]};
    let db;
    try {
      if (!statSync(file, {throwIfNoEntry:false})) return empty;
      db = new DatabaseSync(file, {readOnly:true});
      db.exec('PRAGMA busy_timeout=150; BEGIN');
      const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r=>r.name));
      const fiscal = tables.has('demand_fiscal') && tables.has('fiscal_years');
      const live = tables.has('demand_state') && tables.has('demand');
      if (!live && !fiscal) return empty;
      const state = live ? db.prepare('SELECT latestWithData,lastPulled FROM demand_state WHERE id=1').get() : null;
      const cols = 'date,inventory_type,use_type,park,parent_location,reservations,people,nights';
      const filter = 'facility=:facility AND date BETWEEN :from AND :to';
      const parts = [];
      if (live) parts.push('SELECT '+cols+' FROM demand WHERE '+filter+
        (fiscal?' AND NOT EXISTS(SELECT 1 FROM fiscal_years WHERE demand.date BETWEEN start AND end)':''));
      if (fiscal) parts.push('SELECT '+cols+' FROM demand_fiscal WHERE '+filter);
      const days = db.prepare(`SELECT date,inventory_type,use_type,park,parent_location,
        SUM(reservations) AS reservations,SUM(people) AS people,SUM(nights) AS nights FROM (${parts.join(' UNION ALL ')})
        GROUP BY date,inventory_type,use_type,park,parent_location ORDER BY 1,2,3,4,5`).all({facility,from,to});
      return {...empty, ...state, available:fiscal || state?.lastPulled != null, days};
    } catch {
      throw Object.assign(Error('Reservation demand is temporarily unavailable. The database is busy or unreadable.'), {status:503});
    } finally { db?.close(); }
  }
}
