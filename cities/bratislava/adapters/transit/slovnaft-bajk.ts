import { defineAdapter, ts } from '../../../../server/src/core/adapter.ts';
import { inBounds, type Entity } from '../../../../shared/model.ts';

const URL = 'https://api.citybik.es/v2/networks/slovnaft-bajk';

export interface CityBikesStation {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  timestamp?: string;
  free_bikes?: number;
  empty_slots?: number;
  extra?: { uid?: string; ebikes?: number; online?: boolean; slots?: number };
}

/** Parse CityBikes Slovnaft BAjk station rows into normalized bikeshare entities inside bounds. */
export function parseStations(stations: CityBikesStation[], now = Date.now()): Entity[] {
  const out: Entity[] = [];
  for (const s of stations) {
    const lat = Number(s.latitude), lon = Number(s.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !inBounds(lat, lon)) continue;
    const bikes = typeof s.free_bikes === 'number' ? s.free_bikes : 0;
    const docks = typeof s.empty_slots === 'number' ? s.empty_slots : 0;
    const capacity = Number(s.extra?.slots ?? bikes + docks) || bikes + docks;
    const ebikes = typeof s.extra?.ebikes === 'number' ? s.extra.ebikes : 0;
    const online = s.extra?.online !== false;
    // CityBikes sometimes appends '+00:00Z'; normalize before parsing
    const rawTs = typeof s.timestamp === 'string' ? s.timestamp.replace(/\+00:00Z$/, 'Z') : undefined;
    const t = ts(rawTs) ?? now;
    out.push({
      id: 'slovnaft-bajk:' + String(s.extra?.uid ?? s.id),
      kind: 'bikeshare',
      source: 'slovnaft-bajk',
      label: s.name || 'Slovnaft BAjk',
      lat,
      lon,
      t,
      basis: 'observed',
      expires: now + 15 * 60e3,
      props: {
        bikes,
        ebikes,
        docks,
        capacity,
        status: online ? undefined : 'Out of service',
        url: 'https://slovnaftbajk.sk/',
      },
    });
  }
  return out;
}

/** Slovnaft BAjk docks in Bratislava via the public CityBikes v2 API. Display only; excluded from history. */
export default defineAdapter({
  id: 'slovnaft-bajk',
  intervalMs: 60e3,
  async poll(ctx) {
    const d = await ctx.json<any>(URL);
    const list: CityBikesStation[] = d?.network?.stations ?? [];
    const out = parseStations(list);
    if (!out.length) throw new Error('no Slovnaft BAjk stations in bounds');
    ctx.env('bikeshare', { mapped: out.length, listed: list.length });
    ctx.setEntities(out);
  },
});
