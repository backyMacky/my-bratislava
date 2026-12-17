import { localTime, defineAdapter, plain, ts } from '../../core/adapter.ts';
import { BOUNDS, CENTER, type Entity } from '../../../../shared/model.ts';
import { CITY } from '../../../../shared/city.ts';

const HOUR = 3600e3, DAY = 24 * HOUR;
const OMIT = new Set(CITY.text?.omitSources ?? []);
/** Miles from the city centre to its farthest corner, so the AFDC radius covers the whole map. */
const REACH = Math.ceil(Math.max(...[BOUNDS.south, BOUNDS.north].flatMap((la) => [BOUNDS.west, BOUNDS.east].map((lo) => Math.hypot((la - CENTER.lat) * 69.05, (lo - CENTER.lon) * 69.17 * Math.cos(CENTER.lat * Math.PI / 180))))));

/** U.S. DOE AFDC covers North America; skip in omitted or European/eastern-hemisphere cities to avoid wasted DEMO_KEY downloads. */
const AFDC_COVERED = !OMIT.has('afdc-ev') && (Boolean(CITY.areas) || (CENTER.lon < -30 && CENTER.lat > 15));

/** Public EV charging sites (U.S. DOE Alternative Fuels Data Center): all fast chargers plus the larger Level 2 sites. Locations, not live occupancy. */
const afdc = defineAdapter({
  id: 'afdc-ev',
  intervalMs: 6 * HOUR,
  optional: ['NREL_API_KEY'],
  async poll(ctx) {
    if (!AFDC_COVERED) return ctx.setEntities([]);
    const kept = ctx.cacheGet<Entity[]>('list'); if (kept) return ctx.setEntities(kept); // DEMO_KEY allows only a few dozen requests a day
    const d = await ctx.json(`https://developer.nlr.gov/api/alt-fuel-stations/v1/nearest.json?fuel_type=ELEC&status=E&access=public&latitude=${CENTER.lat}&longitude=${CENTER.lon}&radius=${Math.min(500, REACH)}&limit=all`, { headers: { 'x-api-key': ctx.secret('NREL_API_KEY') ?? 'DEMO_KEY' }, timeoutMs: 60e3 });
    const list: { e: Entity; w: number }[] = [];
    for (const s of d.fuel_stations ?? []) {
      const lat = s.latitude, lon = s.longitude;
      if (!(lat >= BOUNDS.south && lat <= BOUNDS.north && lon >= BOUNDS.west && lon <= BOUNDS.east)) continue;
      const dc = s.ev_dc_fast_num ?? 0, l2 = s.ev_level2_evse_num ?? 0; if (!dc && l2 < 4) continue;
      const kw = Math.max(0, ...(s.ev_charging_units ?? []).flatMap((u: any) => Object.values(u.connectors ?? {}).map((c: any) => c?.power_kw ?? 0)));
      list.push({ w: dc * 10 + l2, e: { id: 'afdc-ev:' + s.id, kind: 'ev', source: 'afdc-ev', basis: 'observed', label: plain(s.station_name, 60).replace(/^([A-Z0-9 /&'.-]+)$/, (x) => x.toLowerCase().replace(/(^|[\s/&-])([a-z])/g, (_, a, b) => a + b.toUpperCase())), lat, lon, t: ts(s.date_last_confirmed ? localTime(s.date_last_confirmed + ' 00:00') : undefined) ?? ts(s.updated_at) ?? Date.now(), props: { network: s.ev_network === 'Non-Networked' ? undefined : s.ev_network, fast: dc || undefined, level2: l2 || undefined, kW: kw || undefined, plugs: (s.ev_connector_types ?? []).join(', ').replace('J1772COMBO', 'CCS').replace('TESLA', 'NACS') || undefined, hours: plain(s.access_days_time, 60) || undefined } } });
    }
    if (!list.length) throw new Error('no stations returned');
    const out = list.sort((a, b) => b.w - a.w).slice(0, 700).map((x) => x.e);
    ctx.cacheSet('list', out, DAY); ctx.setEntities(out);
  },
});

const ocm = defineAdapter({
  id: 'open-charge-map',
  intervalMs: 12 * HOUR,
  requires: ['OPENCHARGEMAP_API_KEY'],
  async poll(ctx) {
    const d = await ctx.json<any[]>(`https://api.openchargemap.io/v3/poi/?output=json&boundingbox=(${BOUNDS.south},${BOUNDS.west}),(${BOUNDS.north},${BOUNDS.east})&maxresults=700&compact=false&verbose=false&statustypeid=50,10,20`, { headers: { 'x-api-key': ctx.secret('OPENCHARGEMAP_API_KEY')! }, timeoutMs: 60e3 });
    const seen = new Set<number | string>(), out: Entity[] = [];
    for (let i = 0; i < (d?.length ?? 0); i++) {
      const s = d[i], addr = s?.AddressInfo;
      if (!addr || s.ID == null || seen.has(s.ID)) continue;
      const lat = addr.Latitude, lon = addr.Longitude;
      if (!(typeof lat === 'number' && typeof lon === 'number' && lat >= BOUNDS.south && lat <= BOUNDS.north && lon >= BOUNDS.west && lon <= BOUNDS.east)) continue;
      seen.add(s.ID);
      let maxKw = 0;
      const conns = s.Connections;
      if (Array.isArray(conns)) for (let j = 0; j < conns.length; j++) { const p = conns[j]?.PowerKW; if (typeof p === 'number' && p > maxKw) maxKw = p; }
      out.push({
        id: 'open-charge-map:' + s.ID, kind: 'ev', source: 'open-charge-map', basis: 'observed', label: plain(addr.Title, 60), lat, lon, t: ts(s.DateLastVerified) ?? ts(s.DateLastStatusUpdate) ?? Date.now(),
        props: { network: s.OperatorInfo?.Title, ports: s.NumberOfPoints ?? undefined, kW: maxKw || undefined, status: s.StatusType?.Title, attribution: 'Open Charge Map, CC BY 4.0' },
      });
    }
    ctx.setEntities(out);
  },
});
export default [afdc, ocm];
