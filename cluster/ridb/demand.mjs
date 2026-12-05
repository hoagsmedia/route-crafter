// Nightly RIDB reservation aggregates. Response rows exist only in memory.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const DAY = 86400000;
const shift = (day, offset) => new Date(Date.parse(day) + offset * DAY).toISOString().slice(0, 10);
const LIMIT = 1000;

export function reservationClient(key, {fetcher = fetch, now = Date.now, wait = sleep} = {}) {
  if (!key) throw Error('RIDB_API_KEY is required.');
  let nextRequest = 0;
  return async function request(day, page, limit = LIMIT, end = day) {
    const url = new URL('https://ridb.recreation.gov/api/v1/reservations');
    url.search = new URLSearchParams({dateFrom: day, dateTo: end, limit, page});
    for (let attempt = 0; attempt < 5; attempt++) {
      if (nextRequest > now()) await wait(nextRequest - now());
      nextRequest = now() + 200;
      let response;
      try {
        response = await fetcher(url, {headers: {apikey: key}, redirect: 'error', signal: AbortSignal.timeout(30000)});
      } catch { /* Network or timeout. Retry without logging any response body. */ }
      if (response?.ok) {
        const body = await response.json();
        if (!Array.isArray(body?.data)) throw Error('Invalid RIDB reservation response.');
        return body;
      }
      await response?.body?.cancel();
      if (response && response.status !== 429 && response.status < 500)
        throw Error('RIDB reservations HTTP ' + response.status);
      const retry = response?.headers.get('retry-after');
      const delay = retry && (Number.isFinite(+retry) ? +retry * 1000 : Date.parse(retry) - now());
      if (delay > 300000 || attempt === 4) throw Error('RIDB unavailable. Stopped at the last completed day.');
      nextRequest = Math.max(nextRequest, now() + Math.max(delay || 0, 1000 * 2 ** attempt));
    }
  };
}

function quantity(value, duration = false) {
  // RIDB also sends " days" for zero nights.
  const raw = String(value ?? '').trim();
  let n = Number(raw);
  if (duration) {
    const match = /^(\d+)(?:\s+days?(?:,\s*\d{1,2}:\d\d:\d\d)?|:\d\d:\d\d)?$/.exec(raw);
    n = !raw || raw === 'days' ? 0 : Number(match?.[1]);
  }
  return Number.isSafeInteger(n) && n >= 0 ? n : NaN;
}

function add(groups, row) {
  if (!row || typeof row !== 'object') return false;
  const start = String(row.start_date ?? row.StartDate ?? '');
  // JSON providers serialize a date either as ISO text or an HTTP-date in GMT.
  const date = /^\w{3}, .* GMT$/.test(start) && Number.isFinite(Date.parse(start))
    ? shift(start, 0) : start.slice(0, 10);
  const facility = row.facility_id ?? row.FacilityID;
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || !Number.isFinite(Date.parse(date)) || shift(date, 0) !== date ||
      facility == null || !String(facility).trim()) return false;
  const people = quantity(row.number_of_people ?? row.NumberOfPeople), nights = quantity(row.nights ?? row.Nights, true);
  if (!Number.isFinite(people) || !Number.isFinite(nights)) return false;
  const dimensions = [String(facility), date, String(row.inventory_type ?? row.InventoryType ?? ''), String(row.use_type ?? row.UseType ?? ''),
    String(row.park ?? row.Park ?? ''), String(row.parent_location ?? row.ParentLocation ?? '')];
  const key = JSON.stringify(dimensions);
  let group = groups.get(key);
  if (!group) {
    group = {dimensions, reservations: 0, people: 0, nights: 0};
    groups.set(key, group);
  }
  group.reservations++;
  group.people += people;
  group.nights += nights;
  return true;
}

// Trust explicit pagination when present, including a provider-imposed page-size cap.
// Without metadata even a short page may be capped. An empty page proves completion.
function more(body, page, read) {
  const meta = body.pagination ?? body.paging ?? body.meta?.pagination ?? body.metadata?.pagination ??
    body.METADATA ?? body.metadata ?? body.meta ?? body;
  const count = meta.total_results ?? body.total_results ?? meta.RESULTS?.TOTAL_COUNT ?? meta.total_count ?? meta.totalCount ?? meta.total_records ?? meta.totalRecords ?? meta.total;
  if (count != null) {
    if (!Number.isSafeInteger(Number(count)) || Number(count) < read) throw Error('Invalid RIDB total.');
    return read < Number(count);
  }
  const pages = meta.total_pages ?? meta.totalPages, last = meta.last_page ?? meta.lastPage;
  if (pages != null || last != null) {
    const pageCount = pages != null ? Number(pages) : Number(last) + 1;
    if (!Number.isSafeInteger(pageCount) || pageCount < 0 || (read && pageCount <= page))
      throw Error('Invalid RIDB page count.');
    return page + 1 < pageCount;
  }
  const hasMore = meta.has_more ?? meta.hasMore;
  if (typeof hasMore === 'boolean') return hasMore;
  for (const name of ['next', 'next_page', 'nextPage'])
    if (Object.hasOwn(meta, name)) return Boolean(meta[name]);
  return body.data.length !== 0;
}

async function readDay(day, request) {
  const groups = new Map(), seen = new Set();
  let read = 0, skipped = 0;
  for (let page = 0; ; page++) {
    const body = await request(day, page);
    // Some APIs return the last page again for an out-of-range page. Fail closed.
    const digest = createHash('sha256').update(JSON.stringify(body.data)).digest('hex');
    if (seen.has(digest)) throw Error('RIDB repeated a reservations page.');
    seen.add(digest);
    for (const row of body.data) {
      if (!add(groups, row)) skipped++;
    }
    read += body.data.length;
    if (!more(body, page, read)) {
      if (read && !groups.size) throw Error('Nonempty reservation day contained zero valid rows.');
      return {groups, skipped};
    }
    if (!body.data.length) throw Error('RIDB pagination ended before the advertised total.');
  }
}

export async function refreshDemand(db, request, {today, windowDays = 400}) {
  db.exec(`
    PRAGMA busy_timeout=5000;
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS demand_state (
      id INTEGER PRIMARY KEY CHECK(id=1), lastPulled TEXT, latestWithData TEXT, probedOn TEXT
    );
    INSERT OR IGNORE INTO demand_state(id) VALUES(1);
    CREATE TABLE IF NOT EXISTS demand (
      pulled TEXT, facility TEXT, date TEXT, inventory_type TEXT, use_type TEXT, park TEXT, parent_location TEXT,
      reservations INTEGER, people INTEGER, nights INTEGER,
      PRIMARY KEY(pulled,facility,date,inventory_type,use_type,park,parent_location)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS demand_facility_date ON demand(facility,date);
    COMMIT;
  `);
  const state = db.prepare('SELECT * FROM demand_state WHERE id=1').get();
  // Probe back through publication lag. A known populated historical date can be
  // older than the initial backfill window; anchor that window to the data itself.
  // Source/report dates can precede a stay in the next fiscal year. Annual stay-date coverage
  // must never advance the API checkpoint or suppress those cross-year reservations.
  const baseline = shift(today,-729), floor = state.latestWithData && state.latestWithData > baseline ? state.latestWithData : baseline;
  let latest = null;
  for (let end = today; end >= floor; ) {
    let start = shift(end, -29);
    if (start < floor) start = floor;
    const hasData = async (from,to) => (await request(from, 0, 1, to)).data.length > 0;
    if (await hasData(start,end)) {
      // Find the latest populated source day even when there are gaps within a month.
      let lo = start, hi = end;
      while (lo < hi) {
        const mid = shift(lo, Math.ceil((Date.parse(hi)-Date.parse(lo))/(2*DAY)));
        if (await hasData(mid,hi)) lo = mid;
        else hi = shift(mid,-1);
      }
      latest = lo; break;
    }
    end = shift(start,-1);
  }
  if (!latest) { db.prepare('UPDATE demand_state SET probedOn=? WHERE id=1').run(today); return; }
  const insert = db.prepare('INSERT INTO demand VALUES(?,?,?,?,?,?,?,?,?,?)');
  // Revisit the boundary day, which may have been only partially published.
  const initial = shift(latest, 1 - windowDays);
  for (let day = state.lastPulled ?? initial; day <= latest; day = shift(day, 1)) {
    const {groups, skipped} = await readDay(day, request);
    if (day === latest && !groups.size) throw Error('Newest reservations disappeared during refresh.');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM demand WHERE pulled=?').run(day);
      for (const g of groups.values()) insert.run(day, ...g.dimensions, g.reservations, g.people, g.nights);
      db.prepare('UPDATE demand_state SET lastPulled=?,latestWithData=?,probedOn=? WHERE id=1').run(day,latest,today);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    if (skipped) console.warn('Skipped invalid reservation rows.', {day, skipped});
  }
}

if (import.meta.main) {
  const db = new DatabaseSync('/ridb/demand.sqlite');
  try {
    const today = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles',
      year:'numeric', month:'2-digit', day:'2-digit'}).format(new Date());
    const key = process.env.RIDB_API_KEY_FILE
      ? readFileSync(process.env.RIDB_API_KEY_FILE, 'utf8').trim() : process.env.RIDB_API_KEY;
    await refreshDemand(db, reservationClient(key), {today});
    console.log(db.prepare('SELECT lastPulled,latestWithData,probedOn FROM demand_state').get());
  } catch (error) {
    // JSON parser errors from the provider can contain response fragments.
    console.error('Reservation refresh stopped.', error instanceof SyntaxError ? 'Invalid JSON.' : error.message);
    process.exitCode = 1;
  } finally { db.close(); }
}
