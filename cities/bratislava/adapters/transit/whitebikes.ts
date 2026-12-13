import { defineAdapter, ts } from '../../../../server/src/core/adapter.ts';
import { inBounds, type Entity } from '../../../../shared/model.ts';

const BASE = 'https://whitebikes.info/gbfs/en';
type Info = [id: string, name: string, lat: number, lon: number];
let info: Info[] | undefined, infoAt = 0;

const on = (v: unknown) => v === true || v === 1 || v === '1';

export function parseWhiteBikes(rows: Info[], statusById: Map<string, any>, feedTs: number, now = Date.now()): Entity[] {
  const out: Entity[] = [];
  for (const [id, name, lat, lon] of rows) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !inBounds(lat, lon)) continue;
    const x = statusById.get(id);
    const t = x?.last_reported > 1e9 ? ts(x.last_reported)! : feedTs;
    const bikes = x && typeof x.num_bikes_available === 'number' ? x.num_bikes_available : 0;
    const docks = x && typeof x.num_docks_available === 'number' ? x.num_docks_available : undefined;
    const offline = x ? !on(x.is_renting) && !on(x.is_returning) : false;
    out.push({
      id: 'whitebikes:' + id,
      kind: 'bikeshare',
      source: 'whitebikes',
      label: `WhiteBikes · ${name}`,
      lat,
      lon,
      t,
      basis: 'observed',
      expires: now + 15 * 60e3,
      props: {
        bikes,
        docks,
        capacity: docks != null ? bikes + docks : Math.max(bikes, 8),
        status: !x ? undefined : offline ? 'Out of service' : !on(x.is_renting) ? 'Returns only' : undefined,
        url: 'https://whitebikes.info/',
      },
    });
  }
  return out;
}

/** WhiteBikes Bratislava community bikeshare via official GBFS 2.3. Excluded from history. */
export default defineAdapter({
  id: 'whitebikes',
  intervalMs: 60e3,
  async poll(ctx) {
    if (!info || Date.now() - infoAt > 6 * 3600e3) {
      const d = await ctx.json<any>(`${BASE}/station_information.json`);
      info = (d.data?.stations ?? [])
        .map((s: any): Info => [String(s.station_id), String(s.name ?? '').trim(), +s.lat, +s.lon])
        .filter((x: Info) => x[2] && x[3]);
      infoAt = Date.now();
    }
    const s = await ctx.json<any>(`${BASE}/station_status.json`);
    const by = new Map<string, any>((s.data?.stations ?? []).map((x: any) => [String(x.station_id), x]));
    const feed = ts(s.last_updated) ?? Date.now();
    const out = parseWhiteBikes(info!, by, feed);
    if (!out.length) throw new Error('no WhiteBikes stations in bounds');
    ctx.setEntities(out);
  },
});
