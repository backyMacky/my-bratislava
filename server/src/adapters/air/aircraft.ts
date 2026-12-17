import { defineAdapter, distM, FT, HttpError, MPS_PER_KNOT, ts, type AdapterContext } from '../../core/adapter.ts';
import { BOUNDS, type Entity } from '../../../../shared/model.ts';
import { AIRLINE, CARRIERS, isHeli, privateId, withhold, type Ac } from './_privacy.ts';
import { airlineName, route, warm } from './_routes.ts';
import { AIRPORT, classify, RunwayLog } from './_runways.ts';
import { CITY } from '../../../../shared/city.ts';
import { aircraftTypeName } from './_types.ts';

/** Where to ask around: the city's own choice, or 40 nautical miles about its centre. */
const AT = CITY.air ?? { lat: +CITY.center.lat.toFixed(2), lon: +CITY.center.lon.toFixed(2), nm: 40 }, HUB = AIRPORT ?? CITY.center;
const COS_HUB = Math.cos((HUB.lat * Math.PI) / 180);
const LOW_SOUTH = BOUNDS.south - 0.2, LOW_NORTH = BOUNDS.north + 0.2, LOW_WEST = BOUNDS.west - 0.2, LOW_EAST = BOUNDS.east + 0.2;
const FI = `https://opendata.adsb.fi/api/v3/lat/${AT.lat}/lon/${AT.lon}/dist/${AT.nm}`, LOL = `https://api.adsb.lol/v2/point/${AT.lat}/${AT.lon}/${AT.nm}`;
export const FI_TIMEOUT_MS = 4500;
export const LOL_TIMEOUT_MS = 12000;
export const MAX_CLEARED = 10_000;
/** adsb.lol allows 500 requests a day without a key (1,000 with a free one). */
const LOL_EVERY = { keyless: 175e3, keyed: 90e3 };
/** GPS height minus sea-level height here (geoid undulation, metres). Left out of city.json, heights can be a few tens of metres off. */
const GEOID = AIRPORT?.geoidM ?? 0;

export interface ProviderState {
  fiAfter: number;
  fiFails: number;
  lolAfter: number;
  lolFails: number;
  lolAt: number;
  fiError: unknown;
}

const st: ProviderState = { fiAfter: 0, fiFails: 0, lolAfter: 0, lolFails: 0, lolAt: 0, fiError: undefined };
const log = new RunwayLog();
/** hex → last time adsb.fi (which carries owners and privacy flags) showed it may be published */
const cleared = new Map<string, number>();
let lastClearedSweep = 0;
let qnhScratch = new Float64Array(256);

/** Zero-allocation QNH median using a reusable Float64Array scratch buffer. */
export function medianQnh(list: readonly Ac[]): number {
  const n = list.length;
  if (n < 5) return 1013.25;
  if (qnhScratch.length < n) qnhScratch = new Float64Array(Math.max(n, qnhScratch.length * 2));
  let count = 0;
  for (let i = 0; i < n; i++) {
    const q = list[i]?.nav_qnh;
    if (typeof q === 'number' && q > 940 && q < 1060 && Math.abs(q - 1013.25) > 0.3) qnhScratch[count++] = q;
  }
  if (count < 5) return 1013.25;
  const slice = qnhScratch.subarray(0, count);
  slice.sort();
  return slice[count >> 1];
}

export async function fetchAircraftSnapshot(
  ctx: Pick<AdapterContext, 'json' | 'secret'>,
  state: ProviderState = st,
  t = Date.now(),
): Promise<{ list: Ac[]; now: number; via: 'adsb.fi' | 'adsb.lol' } | undefined> {
  const prefer = ctx.secret('AIRCRAFT_PROVIDER');
  if (prefer !== 'adsb.lol' && t >= state.fiAfter) {
    try {
      const d = await ctx.json<any>(FI, { timeoutMs: FI_TIMEOUT_MS });
      const list = Array.isArray(d?.aircraft) ? d.aircraft : Array.isArray(d?.ac) ? d.ac : undefined;
      if (!list) throw new Error('malformed adsb.fi payload');
      state.fiFails = 0; state.fiError = undefined;
      return { list, now: ts(d.now) ?? t, via: 'adsb.fi' };
    } catch (e) {
      // errors count toward adsb.fi's limit, so step back while failing over immediately to adsb.lol in the same poll
      state.fiError = e; state.fiFails++;
      state.fiAfter = t + Math.max(e instanceof HttpError ? e.retryAfterMs ?? 0 : 0, Math.min(15e3 * 2 ** (state.fiFails - 1), 300e3));
    }
  }
  if (t >= state.lolAfter) {
    const key = ctx.secret('ADSB_LOL_API_KEY');
    const budget = key ? LOL_EVERY.keyed : LOL_EVERY.keyless;
    try {
      const d = await ctx.json<any>(LOL, { timeoutMs: LOL_TIMEOUT_MS, headers: key ? { 'x-api-key': key } : {} });
      const list = Array.isArray(d?.ac) ? d.ac : Array.isArray(d?.aircraft) ? d.aircraft : undefined;
      if (!list) throw new Error('malformed adsb.lol payload');
      const doneAt = Date.now();
      state.lolFails = 0;
      state.lolAfter = t + budget;
      state.lolAt = doneAt;
      return { list, now: ts(d.now) ?? doneAt, via: 'adsb.lol' };
    } catch (e) {
      // Exponential backoff floored at 15s and capped at the daily budget interval so repeated failures stay within 500 req/day keyless.
      state.lolFails = (state.lolFails ?? 0) + 1;
      const expBackoff = Math.min(15e3 * 2 ** (state.lolFails - 1), budget);
      state.lolAfter = t + Math.max(e instanceof HttpError ? e.retryAfterMs ?? 0 : 0, expBackoff);
      if (t - state.lolAt < 200e3) return undefined;
      throw e;
    }
  }
  // Between budgeted fallback polls there is nothing new to say; past that, admit the outage.
  if (t - state.lolAt < 200e3) return undefined;
  throw state.fiError ?? new Error('no aircraft provider available');
}

const lowOrderScratch: { call: string; d2: number }[] = [];

export function parseAircraftBatch(
  list: readonly Ac[],
  now: number,
  t0: number,
  via: 'adsb.fi' | 'adsb.lol',
  clearedMap: Map<string, number> = cleared,
  runwayLog: RunwayLog = log,
): { entities: Entity[]; warmCalls: string[]; withheld: number } {
  if (t0 - lastClearedSweep > 60e3 || clearedMap.size > MAX_CLEARED) {
    for (const [h, t] of clearedMap) if (t0 - t > 24 * 3600e3) clearedMap.delete(h);
    while (clearedMap.size > MAX_CLEARED) clearedMap.delete(clearedMap.keys().next().value!);
    lastClearedSweep = t0;
  }
  const qnh = medianQnh(list);
  const out: Entity[] = [], calls: string[] = [];
  lowOrderScratch.length = 0;
  let withheld = 0;

  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a || typeof a !== 'object' || typeof a.hex !== 'string') continue;
    const lat = a.lat, lon = a.lon;
    if (
      typeof lat !== 'number' || typeof lon !== 'number' ||
      !Number.isFinite(lat) || !Number.isFinite(lon) ||
      lat < -90 || lat > 90 || lon < -180 || lon > 180 ||
      (Math.abs(lat) < 1e-4 && Math.abs(lon) < 1e-4)
    ) continue;

    const ground = a.alt_baro === 'ground';
    const age = a.seen_pos ?? 0;
    if (typeof age !== 'number' || !Number.isFinite(age) || age < 0 || age > (ground ? 120 : 60)) continue;

    const call = typeof a.flight === 'string' ? a.flight.trim() || undefined : undefined;
    const match = call ? AIRLINE.exec(call) : null;
    const airline = match ? call : undefined;
    const prefix = match?.[1];

    if (via === 'adsb.lol'
      ? withhold(a) || !(clearedMap.has(a.hex) || (!!prefix && CARRIERS.has(prefix)))
      : withhold(a)) {
      withheld++;
      clearedMap.delete(a.hex);
      continue;
    }
    if (via === 'adsb.fi') {
      if (clearedMap.has(a.hex)) clearedMap.delete(a.hex);
      clearedMap.set(a.hex, t0);
      if (clearedMap.size > MAX_CLEARED) clearedMap.delete(clearedMap.keys().next().value!);
    }

    const t = now - age * 1000;
    const validGeom = typeof a.alt_geom === 'number' && Number.isFinite(a.alt_geom) && a.alt_geom >= -1500 && a.alt_geom <= 80000 ? a.alt_geom : undefined;
    const validBaro = typeof a.alt_baro === 'number' && Number.isFinite(a.alt_baro) && a.alt_baro >= -1500 && a.alt_baro <= 80000 ? a.alt_baro : undefined;
    const alt = ground
      ? (AIRPORT && distM(lat, lon, AIRPORT.lat, AIRPORT.lon) < 4000 ? AIRPORT.groundM ?? 0 : undefined)
      : validGeom != null ? Math.max(0, validGeom * FT - GEOID)
      : validBaro != null ? Math.max(0, validBaro * FT + (qnh - 1013.25) * 8.23) : undefined;

    const rawRate = a.geom_rate ?? a.baro_rate;
    const vr = typeof rawRate === 'number' && Number.isFinite(rawRate) && Math.abs(rawRate) <= 12000 ? rawRate * FT / 60 : undefined;
    const gs = typeof a.gs === 'number' && Number.isFinite(a.gs) && a.gs >= 0 && a.gs <= 1500 ? a.gs * MPS_PER_KNOT : undefined;
    const rawHdg = a.track ?? a.true_heading;
    const heading = typeof rawHdg === 'number' && Number.isFinite(rawHdg) && rawHdg >= 0 && rawHdg <= 360 ? rawHdg : undefined;

    let rw: { op: 'arr' | 'dep'; rwy: string } | undefined;
    const heli = isHeli(a);
    if (AIRPORT && !ground && !heli && alt != null && gs != null && typeof a.track === 'number' && Number.isFinite(a.track) && vr != null && distM(lat, lon, AIRPORT.lat, AIRPORT.lon) < 20e3) {
      rw = classify({ lat, lon, alt, track: a.track, gs, vr });
      if (rw && airline) runwayLog.add(a.hex, rw.op, rw.rwy, t);
    }

    if (airline) {
      if (lat >= LOW_SOUTH && lat <= LOW_NORTH && lon >= LOW_WEST && lon <= LOW_EAST && (alt ?? 0) < 3000) {
        const dLat = lat - HUB.lat, dLon = (lon - HUB.lon) * COS_HUB;
        lowOrderScratch.push({ call: airline, d2: dLat * dLat + dLon * dLon });
      } else {
        calls.push(airline);
      }
    }

    const leg = airline ? route(airline, lat, lon, rw?.op, t0) : undefined;
    const name = airline ? airlineName(airline, prefix) : undefined;
    const typeName = aircraftTypeName(a.t, a.desc);
    out.push({
      id: 'aircraft:' + (airline ? a.hex : privateId(a.hex)), kind: heli ? 'helicopter' : 'aircraft', source: 'aircraft', basis: 'observed',
      // a registration used as a callsign identifies its owner, so private aircraft are described by type only
      label: airline ? (name ? `${name} ${match![2]}` : airline) : typeName ?? a.t ?? (heli ? 'Helicopter' : 'Private aircraft'),
      lat, lon, alt: alt == null ? undefined : Math.round(alt), heading, speed: gs == null ? undefined : +gs.toFixed(1), t,
      expires: t0 + (via === 'adsb.fi' ? 60e3 : 200e3),
      props: {
        callsign: airline, type: a.t, typeName, category: a.category, onGround: ground || undefined, vr: vr == null ? undefined : +vr.toFixed(1),
        squawk: a.squawk, airline: name, from: leg?.from, to: leg?.to, routeBasis: leg ? 'scheduled' : undefined,
        runway: rw?.rwy, phase: rw ? (rw.op === 'arr' ? `Landing runway ${rw.rwy}` : `Departing runway ${rw.rwy}`) : undefined, via,
      },
    });
  }

  lowOrderScratch.sort((x, y) => x.d2 - y.d2);
  const warmCalls = new Array<string>(lowOrderScratch.length + calls.length);
  for (let i = 0; i < lowOrderScratch.length; i++) warmCalls[i] = lowOrderScratch[i].call;
  for (let i = 0; i < calls.length; i++) warmCalls[lowOrderScratch.length + i] = calls[i];
  lowOrderScratch.length = 0;

  return { entities: out, warmCalls, withheld };
}

/** Aircraft around the city from community ADS-B receivers: adsb.fi, falling back to adsb.lol. */
export default defineAdapter({
  id: 'aircraft',
  intervalMs: 5000,
  staleAfterMs: 60e3,
  optional: ['AIRCRAFT_PROVIDER', 'ADSB_LOL_API_KEY'],
  async poll(ctx) {
    const snap = await fetchAircraftSnapshot(ctx); if (!snap) return;
    const { list, now, via } = snap, t0 = Date.now();
    const { entities, warmCalls } = parseAircraftBatch(list, now, t0, via, cleared, log);
    ctx.setEntities(entities);
    warm(ctx, warmCalls, t0);
    const s = log.summary();
    if (s.last) ctx.env('runways', { airport: AIRPORT?.iata, ...s, last: undefined }, s.last, 'estimated');
  },
});
