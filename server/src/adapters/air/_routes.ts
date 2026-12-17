import { csv, distM, HttpError, type AdapterContext } from '../../core/adapter.ts';
import { AIRLINE } from './_privacy.ts';
import { AIRPORT } from './_runways.ts';

/**
 * Callsign → route from Virtual Radar Server's standing data (CC0), one CSV per airline, and airport names from OurAirports
 * (public domain). Community-maintained schedules: every leg is checked against where the aircraft actually is before use.
 */
const VRS = 'https://raw.githubusercontent.com/vradarserver/standing-data/main';
export type Airport = [iata: string, city: string, lat: number, lon: number];
export interface Leg { from: string; to: string; fromIata: string; toIata: string }

export const MAX_ROUTE_AIRLINES = 128;
export const MAX_CALLSIGN_CACHE = 1024;
export const MAX_TRIED_AIRLINES = 256;
export const POSITIVE_CALLSIGN_TTL_MS = 10 * 60e3;
export const NEGATIVE_CALLSIGN_TTL_MS = 30 * 60e3;
export const NEGATIVE_AIRLINE_TTL_MS = 6 * 3600e3;

interface CachedLeg {
  leg: Leg | undefined;
  /** true only when the callsign is absent from the airline's route table (position-independent negative). */
  unmapped: boolean;
  expires: number;
  lat: number;
  lon: number;
  low?: 'arr' | 'dep';
  tableRef: Record<string, string>;
}

let airports: Record<string, Airport> | undefined, airlines: Record<string, string> | undefined;
const routes = new Map<string, Record<string, string>>();
const tried = new Map<string, number>();
const callsignCache = new Map<string, CachedLeg>();
let busy = false, lastFetch = 0;

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const v = map.get(key);
  if (v !== undefined) { map.delete(key); map.set(key, v); }
  return v;
}

function lruSet<K, V>(map: Map<K, V>, key: K, val: V, max: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > max) map.delete(map.keys().next().value!);
}

async function load(ctx: AdapterContext, want: string | undefined, now = Date.now()) {
  airports ??= ctx.cacheGet('airports'); airlines ??= ctx.cacheGet('airlines');
  if (!airlines) {
    const rows = csv(await ctx.text(`${VRS}/airlines/schema-01/airlines.csv`));
    ctx.cacheSet('airlines', airlines = Object.fromEntries(rows.filter((r) => /^[A-Z]{3}$/.test(r.ICAO)).map((r) => [r.ICAO, r.Name])), 30 * 86400e3); return;
  }
  if (!airports) {
    const rows = csv(await ctx.text('https://davidmegginson.github.io/ourairports-data/airports.csv', { timeoutMs: 60e3 }));
    airports = {};
    for (const r of rows) if (/^(large|medium)_airport$/.test(r.type) && r.iata_code && r.ident.length === 4)
      airports[r.icao_code || r.ident] = [r.iata_code, r.municipality.replace(/\s*\(.*/, '') || r.name, +(+r.latitude_deg).toFixed(3), +(+r.longitude_deg).toFixed(3)];
    ctx.cacheSet('airports', airports, 30 * 86400e3); return;
  }
  if (!want) return;
  lruSet(tried, want, now, MAX_TRIED_AIRLINES);
  try {
    const rows = csv(await ctx.text(`${VRS}/routes/schema-01/${want[0]}/${want}-all.csv`));
    const m: Record<string, string> = {};
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.Callsign && r.AirportCodes) m[r.Callsign] = r.AirportCodes;
    }
    lruSet(routes, want, m, MAX_ROUTE_AIRLINES);
    ctx.cacheSet('routes:' + want, m, 7 * 86400e3);
  } catch (e) {
    // Unmapped regional/charter carriers return 404 on standing-data: cache empty table with negative TTL so we neither re-fetch nor stall other airlines for 60s.
    if (e instanceof HttpError && e.status === 404) {
      lruSet(routes, want, {}, MAX_ROUTE_AIRLINES);
      ctx.cacheSet('routes:' + want, {}, NEGATIVE_AIRLINE_TTL_MS);
      return;
    }
    throw e;
  }
}

/** Fetch at most one missing file every few seconds, in the background; never delays positions. */
export function warm(ctx: AdapterContext, callsigns: string[], now = Date.now()) {
  if (busy || now - lastFetch < 3000) return;
  let want: string | undefined;
  const seenPrefix = new Set<string>();
  for (let i = 0; i < callsigns.length; i++) {
    const c = callsigns[i];
    const a = c.length >= 4 ? c.slice(0, 3) : undefined;
    if (!a || seenPrefix.has(a) || !AIRLINE.test(c)) continue;
    seenPrefix.add(a);
    if (lruGet(routes, a) !== undefined) continue;
    const hit = ctx.cacheGet<Record<string, string>>('routes:' + a);
    if (hit !== undefined) { lruSet(routes, a, hit, MAX_ROUTE_AIRLINES); continue; }
    const prev = tried.get(a);
    if (prev === undefined || now - prev > NEGATIVE_AIRLINE_TTL_MS) { want = a; break; }
  }
  if (!want && airports && airlines) return;
  busy = true; lastFetch = now;
  load(ctx, want, now).catch(() => { lastFetch = now + 60e3; }).finally(() => { busy = false; });
}

export const airlineName = (callsign: string, prefix?: string) => airlines?.[prefix ?? (AIRLINE.exec(callsign)?.[1] ?? '')];

/** Pick the leg the aircraft can plausibly be flying, or nothing. Uses bounded LRU with negative-lookup TTL. */
export function route(callsign: string, lat: number, lon: number, low?: 'arr' | 'dep', now = Date.now()): Leg | undefined {
  if (!airports) return undefined;
  const prefix = callsign.length >= 4 && AIRLINE.test(callsign) ? callsign.slice(0, 3) : undefined;
  if (!prefix) return undefined;
  const table = lruGet(routes, prefix);
  if (!table) return undefined;

  const cached = lruGet(callsignCache, callsign);
  if (
    cached &&
    cached.tableRef === table &&
    now < cached.expires &&
    (cached.unmapped || (cached.low === low && Math.abs(lat - cached.lat) < 0.35 && Math.abs(lon - cached.lon) < 0.35))
  ) {
    return cached.leg;
  }

  const raw = table[callsign];
  if (!raw) {
    lruSet(callsignCache, callsign, { leg: undefined, unmapped: true, expires: now + NEGATIVE_CALLSIGN_TTL_MS, lat, lon, low, tableRef: table }, MAX_CALLSIGN_CACHE);
    return undefined;
  }

  const codes = raw.split('-');
  let best: { leg: Leg; detour: number } | undefined;
  for (let i = 0; i + 1 < codes.length; i++) {
    const a = airports[codes[i]], b = airports[codes[i + 1]]; if (!a || !b) continue;
    const len = distM(a[2], a[3], b[2], b[3]), detour = distM(a[2], a[3], lat, lon) + distM(lat, lon, b[2], b[3]) - len;
    if (detour > Math.max(150e3, len * 0.15)) continue;
    if (AIRPORT && (low === 'arr' && codes[i + 1] !== AIRPORT.icao || low === 'dep' && codes[i] !== AIRPORT.icao)) continue;
    if (!best || detour < best.detour) best = { detour, leg: { from: `${a[1]} (${a[0]})`, to: `${b[1]} (${b[0]})`, fromIata: a[0], toIata: b[0] } };
  }
  const leg = best?.leg;
  lruSet(callsignCache, callsign, {
    leg,
    unmapped: false,
    expires: now + (leg ? POSITIVE_CALLSIGN_TTL_MS : NEGATIVE_CALLSIGN_TTL_MS),
    lat,
    lon,
    low,
    tableRef: table,
  }, MAX_CALLSIGN_CACHE);
  return leg;
}

export function seedRouteDataForTest(data: {
  airports?: Record<string, Airport>;
  airlines?: Record<string, string>;
  routes?: Record<string, Record<string, string>>;
}): void {
  if (data.airports) airports = data.airports;
  if (data.airlines) airlines = data.airlines;
  if (data.routes) {
    for (const [k, v] of Object.entries(data.routes)) lruSet(routes, k, v, MAX_ROUTE_AIRLINES);
  }
}

export function resetRouteCachesForTest(): void {
  airports = undefined;
  airlines = undefined;
  routes.clear();
  tried.clear();
  callsignCache.clear();
  busy = false;
  lastFetch = 0;
}

export function routeCacheStats() {
  return { airlineTables: routes.size, callsignEntries: callsignCache.size, triedAirlines: tried.size, busy };
}
