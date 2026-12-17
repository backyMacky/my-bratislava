import { defineAdapter, plain, ts } from '../../../../server/src/core/adapter.ts';
import { inBounds, type Entity } from '../../../../shared/model.ts';

const URL = 'https://api.citybik.es/v2/networks/slovnaft-bajk';

/** Drop phantom/decommissioned CityBikes docks whose provider timestamp is more than 72 hours stale. */
export const STALE_DOCK_MS = 3 * 86400e3;

const ACRONYMS = new Set(['SNP', 'SAV', 'STU', 'UK', 'NBS', 'MHD', 'OD', 'OC', 'DK', 'ZŠ', 'MŠ', 'VŠ', 'II', 'III', 'IV']);
const LOWER_WORDS = new Set(['na', 'pri', 'nad', 'pod', 'v', 'vo', 'z', 'zo', 'u', 'k', 'ku', 'a', 'od', 'po']);

export interface CityBikesStation {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  timestamp?: string;
  free_bikes?: number;
  empty_slots?: number | null;
  extra?: {
    uid?: string | number;
    ebikes?: number;
    normal_bikes?: number;
    online?: boolean;
    slots?: number;
    status?: string;
  };
}

/** Normalize CityBikes ISO timestamp quirks ('+00:00Z', '+0000') into epoch ms. */
export function parseCityBikesTs(raw: unknown, now = Date.now()): number | undefined {
  if (raw == null || raw === '') return undefined;
  if (typeof raw === 'number') {
    const parsed = ts(raw);
    return parsed !== undefined ? Math.min(parsed, now + 5 * 60e3) : undefined;
  }
  const norm = String(raw)
    .trim()
    .replace(/\+00:00Z$/i, 'Z')
    .replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const parsed = ts(norm);
  return parsed !== undefined ? Math.min(parsed, now + 5 * 60e3) : undefined;
}

/** Clean Slovak UTF-8 station labels: NFC normalization, strip numeric dock prefixes, fix ALL-CAPS. */
export function cleanSlovakStationName(raw: unknown): string {
  const base = plain(String(raw ?? '').normalize('NFC'), 90)
    .replace(/^(?:#?\d{1,4}\s*[-–.:]\s*)/, '')
    .replace(/\s*[–—-]\s*/g, ' – ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!base) return 'Slovnaft BAjk';
  const upper = base.toLocaleUpperCase('sk-SK');
  const lower = base.toLocaleLowerCase('sk-SK');
  if (base !== upper || upper === lower) return base;

  return lower
    .split(/\s+/)
    .map((word, idx) => {
      const bare = word.replace(/^[([{"']+|[)\]}"'.,:;]+$/g, '').toLocaleUpperCase('sk-SK');
      if (ACRONYMS.has(bare)) return word.toLocaleUpperCase('sk-SK');
      if (idx > 0 && LOWER_WORDS.has(word)) return word;
      return word.replace(/\p{L}/u, (ch) => ch.toLocaleUpperCase('sk-SK'));
    })
    .join(' ');
}

const nonNegInt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : undefined;

/** Parse CityBikes Slovnaft BAjk station rows into normalized bikeshare entities inside Bratislava bounds. */
export function parseStations(stations: CityBikesStation[], now = Date.now()): Entity[] {
  const byId = new Map<string, Entity>();
  for (const s of stations ?? []) {
    if (!s) continue;
    const lat = Number(s.latitude);
    const lon = Number(s.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !inBounds(lat, lon)) continue;

    const uid = String(s.extra?.uid ?? s.id ?? '').trim();
    if (!uid) continue;

    const parsedTs = parseCityBikesTs(s.timestamp, now);
    if (parsedTs !== undefined && now - parsedTs > STALE_DOCK_MS) continue;
    const t = parsedTs ?? now;

    const bikes = nonNegInt(s.free_bikes) ?? 0;
    const docks = nonNegInt(s.empty_slots) ?? 0;
    const normal = nonNegInt(s.extra?.normal_bikes);
    const rawEbikes = nonNegInt(s.extra?.ebikes) ?? (normal !== undefined ? Math.max(0, bikes - normal) : 0);
    const ebikes = Math.min(bikes, rawEbikes);
    const classicBikes = bikes - ebikes;
    const slots = nonNegInt(s.extra?.slots) ?? 0;
    const capacity = Math.max(bikes + docks, slots);

    const extraStatus = typeof s.extra?.status === 'string' ? s.extra.status : '';
    const online = s.extra?.online !== false && !/closed|offline|inactive|maintenance/i.test(extraStatus);

    const entityId = 'slovnaft-bajk:' + uid;
    const prev = byId.get(entityId);
    if (prev && prev.t > t) continue;

    byId.set(entityId, {
      id: entityId,
      kind: 'bikeshare',
      source: 'slovnaft-bajk',
      label: cleanSlovakStationName(s.name),
      lat,
      lon,
      t,
      basis: 'observed',
      expires: now + 15 * 60e3,
      props: {
        bikes,
        ebikes,
        classicBikes,
        docks,
        capacity,
        ...(online ? {} : { status: 'Out of service' }),
        url: 'https://slovnaftbajk.sk/',
      },
    });
  }
  return [...byId.values()];
}

/** Slovnaft BAjk docks in Bratislava via the public CityBikes v2 API. Display only; excluded from history. */
export default defineAdapter({
  id: 'slovnaft-bajk',
  intervalMs: 60e3,
  async poll(ctx) {
    const now = Date.now();
    const d = await ctx.json<any>(URL);
    const list: CityBikesStation[] = Array.isArray(d?.network?.stations) ? d.network.stations : [];
    const out = parseStations(list, now);
    if (!out.length) throw new Error('no Slovnaft BAjk stations in bounds');
    let bikes = 0;
    let ebikes = 0;
    let docks = 0;
    for (const e of out) {
      bikes += Number(e.props.bikes) || 0;
      ebikes += Number(e.props.ebikes) || 0;
      docks += Number(e.props.docks) || 0;
    }
    ctx.env('bikeshare', { mapped: out.length, listed: list.length, bikes, ebikes, classicBikes: bikes - ebikes, docks });
    ctx.setEntities(out);
  },
});
