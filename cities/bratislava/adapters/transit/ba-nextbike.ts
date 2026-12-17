import { defineAdapter, plain, ts } from '../../../../server/src/core/adapter.ts';
import { inBounds, type Entity } from '../../../../shared/model.ts';

const BASE = 'https://gbfs.nextbike.net/maps/gbfs/v2/nextbike_bi/sk';

/** Cache static GBFS station_information + vehicle_types for 1 hour with transient error fallback. */
export const NEXTBIKE_INFO_TTL_MS = 60 * 60e3;

export interface NextbikeStationMeta {
  id: string;
  name: string;
  lat: number;
  lon: number;
  capacity?: number;
  virtual?: boolean;
  rent?: string;
}

let cachedMeta: NextbikeStationMeta[] | undefined;
let cachedElectricTypes = new Set<string>();
let cachedAt = 0;

const on = (v: unknown) => v === true || v === 1 || v === '1';

/** Accept only HTTPS rental deep-links from GBFS rental_uris. */
export function rentUri(u: any): string | undefined {
  const candidate = u?.web ?? u?.ios ?? u?.android;
  return typeof candidate === 'string' && /^https:\/\//.test(candidate) ? candidate : undefined;
}

/** Reset in-memory GBFS metadata cache (used by unit tests). */
export function resetNextbikeCache(): void {
  cachedMeta = undefined;
  cachedElectricTypes = new Set<string>();
  cachedAt = 0;
}

/** Extract vehicle_type_ids with electric propulsion from GBFS 2.3 vehicle_types.json. */
export function parseElectricVehicleTypes(vehicleTypes: unknown[]): Set<string> {
  const out = new Set<string>();
  for (const raw of vehicleTypes ?? []) {
    const vt = raw as Record<string, unknown> | null;
    if (!vt) continue;
    const id = String(vt.vehicle_type_id ?? '').trim();
    const prop = String(vt.propulsion_type ?? '').toLowerCase();
    if (id && (prop === 'electric' || prop === 'electric_assist')) out.add(id);
  }
  return out;
}

/** Parse GBFS station_information.json rows strictly within Bratislava bounds. */
export function parseNextbikeInfo(stations: unknown[]): NextbikeStationMeta[] {
  const out: NextbikeStationMeta[] = [];
  const seen = new Set<string>();
  for (const raw of stations ?? []) {
    const s = raw as Record<string, unknown> | null;
    if (!s) continue;
    const id = String(s.station_id ?? '').trim();
    const lat = Number(s.lat);
    const lon = Number(s.lon);
    if (!id || seen.has(id) || !Number.isFinite(lat) || !Number.isFinite(lon) || !inBounds(lat, lon)) continue;
    seen.add(id);
    const name = plain(String(s.name ?? '').normalize('NFC'), 90).trim() || `Station ${id}`;
    const rawCap = Number(s.capacity);
    const capacity = Number.isFinite(rawCap) && rawCap > 0 ? Math.floor(rawCap) : undefined;
    out.push({
      id,
      name,
      lat,
      lon,
      capacity,
      virtual: s.is_virtual_station === true,
      rent: rentUri(s.rental_uris),
    });
  }
  return out;
}

/** Join cached station metadata with live GBFS station_status.json counts. */
export function parseNextbikeStations(
  meta: NextbikeStationMeta[],
  statusRows: unknown[],
  electricTypes: ReadonlySet<string>,
  feedTs: number,
  now = Date.now(),
): Entity[] {
  const byId = new Map<string, any>();
  for (const raw of statusRows ?? []) {
    const row = raw as Record<string, unknown> | null;
    if (row?.station_id != null) byId.set(String(row.station_id), row);
  }

  const out: Entity[] = [];
  for (const st of meta) {
    if (!Number.isFinite(st.lat) || !Number.isFinite(st.lon) || !inBounds(st.lat, st.lon)) continue;
    const x = byId.get(st.id);
    const rep = x && Number(x.last_reported) > 1e9 ? ts(x.last_reported) : undefined;
    const t = rep !== undefined && rep <= now + 5 * 60e3 ? rep : feedTs;

    const bikes = x && typeof x.num_bikes_available === 'number' && Number.isFinite(x.num_bikes_available)
      ? Math.max(0, Math.floor(x.num_bikes_available))
      : 0;
    const hasDocks = x && typeof x.num_docks_available === 'number' && Number.isFinite(x.num_docks_available) && x.num_docks_available > 0;
    const docks = hasDocks ? Math.floor(x.num_docks_available) : undefined;

    let rawEbikes = x && typeof x.num_ebikes_available === 'number' && Number.isFinite(x.num_ebikes_available)
      ? Math.max(0, Math.floor(x.num_ebikes_available))
      : 0;
    if (!rawEbikes && Array.isArray(x?.vehicle_types_available) && electricTypes.size > 0) {
      for (const vta of x.vehicle_types_available) {
        const tid = String(vta?.vehicle_type_id ?? '');
        const cnt = Number(vta?.count);
        if (electricTypes.has(tid) && Number.isFinite(cnt) && cnt > 0) rawEbikes += Math.floor(cnt);
      }
    }
    const ebikes = Math.min(bikes, rawEbikes);
    const classicBikes = bikes - ebikes;
    const capacity = docks !== undefined
      ? Math.max(st.capacity ?? 0, bikes + docks)
      : Math.max(st.capacity ?? 6, bikes);

    const installed = !x || x.is_installed == null ? true : on(x.is_installed);
    const renting = x ? on(x.is_renting) : true;
    const returning = x ? on(x.is_returning) : true;
    const offline = x ? !installed || (!renting && !returning) : false;
    const status = !x
      ? undefined
      : offline
        ? 'Out of service'
        : !renting
          ? 'Returns only'
          : !returning
            ? 'Rentals only'
            : undefined;

    out.push({
      id: 'ba-nextbike:' + st.id,
      kind: 'bikeshare',
      source: 'ba-nextbike',
      label: `nextbike · ${st.name}`,
      lat: st.lat,
      lon: st.lon,
      t,
      basis: 'observed',
      expires: now + 15 * 60e3,
      props: {
        bikes,
        ...(ebikes > 0 ? { ebikes } : {}),
        classicBikes,
        ...(docks !== undefined ? { docks } : {}),
        capacity,
        ...(st.virtual ? { virtualStation: true } : {}),
        ...(st.rent ? { rent: st.rent } : {}),
        ...(status ? { status } : {}),
        url: 'https://nextbikeslovakia.com/',
      },
    });
  }
  return out;
}

/** nextbike Bratislava (IDS BK integrated bikeshare) via official GBFS 2.3 (CC0-1.0, zero API key). */
export default defineAdapter({
  id: 'ba-nextbike',
  intervalMs: 60e3,
  async poll(ctx) {
    const now = Date.now();
    if (!cachedMeta || now - cachedAt >= NEXTBIKE_INFO_TTL_MS) {
      try {
        const [infoRes, vtRes] = await Promise.allSettled([
          ctx.json<any>(`${BASE}/station_information.json`),
          ctx.json<any>(`${BASE}/vehicle_types.json`),
        ]);
        if (infoRes.status !== 'fulfilled') throw infoRes.reason;
        const nextMeta = parseNextbikeInfo(infoRes.value?.data?.stations ?? []);
        if (!nextMeta.length) throw new Error('empty nextbike station_information');
        cachedMeta = nextMeta;
        if (vtRes.status === 'fulfilled') {
          cachedElectricTypes = parseElectricVehicleTypes(vtRes.value?.data?.vehicle_types ?? []);
        }
        cachedAt = now;
      } catch (err) {
        if (!cachedMeta || !cachedMeta.length) throw err;
        ctx.log(`ba-nextbike metadata refresh failed, keeping ${cachedMeta.length} cached stations: ${(err as Error).message}`);
      }
    }

    const statusDoc = await ctx.json<any>(`${BASE}/station_status.json`);
    const rawFeedTs = ts(statusDoc?.last_updated);
    const feedTs = rawFeedTs !== undefined && rawFeedTs <= now + 5 * 60e3 ? rawFeedTs : now;
    const out = parseNextbikeStations(cachedMeta, statusDoc?.data?.stations ?? [], cachedElectricTypes, feedTs, now);
    if (!out.length) throw new Error('no nextbike Bratislava stations in bounds');

    let totalBikes = 0;
    let totalEbikes = 0;
    for (const e of out) {
      totalBikes += Number(e.props.bikes) || 0;
      totalEbikes += Number(e.props.ebikes) || 0;
    }
    ctx.env('nextbike', { mapped: out.length, bikes: totalBikes, ebikes: totalEbikes });
    ctx.setEntities(out);
  },
});
