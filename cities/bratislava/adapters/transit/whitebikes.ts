import { defineAdapter, plain, ts } from '../../../../server/src/core/adapter.ts';
import { inBounds, type Entity } from '../../../../shared/model.ts';

const BASE = 'https://whitebikes.info/gbfs/en';

/** Refresh static GBFS station metadata every 6 hours (4/day), falling back to cached stands on transient errors. */
export const INFO_TTL_MS = 6 * 3600e3;

export type WhiteBikesInfo = [id: string, name: string, lat: number, lon: number, capacity?: number];

let info: WhiteBikesInfo[] | undefined;
let infoAt = 0;

const ACRONYMS = new Set(['SNP', 'SAV', 'STU', 'UK', 'NBS', 'MHD', 'OD', 'OC', 'DK', 'ZŠ', 'MŠ', 'VŠ', 'II', 'III', 'IV']);
const LOWER_WORDS = new Set(['na', 'pri', 'nad', 'pod', 'v', 'vo', 'z', 'zo', 'u', 'k', 'ku', 'a', 'od', 'po']);

const on = (v: unknown) => v === true || v === 1 || v === '1';

/** Normalize WhiteBikes stand names (often ALL-CAPS Slovak in GBFS) to clean NFC Slovak UTF-8. */
export function cleanStandName(raw: unknown): string {
  const base = plain(String(raw ?? '').normalize('NFC'), 90)
    .replace(/^(?:#?\d{1,4}\s*[-–.:]\s*)/, '')
    .trim();
  if (!base) return 'Stand';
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

/** Reset in-memory station_information cache (used by tests). */
export function resetWhiteBikesCache(): void {
  info = undefined;
  infoAt = 0;
}

/** Parse raw GBFS station_information rows, keeping only finite coordinates inside Bratislava bounds. */
export function parseStationInformation(stations: unknown[]): WhiteBikesInfo[] {
  const out: WhiteBikesInfo[] = [];
  const seen = new Set<string>();
  for (const raw of stations ?? []) {
    const s = raw as Record<string, unknown> | null;
    if (!s) continue;
    const id = String(s.station_id ?? '').trim();
    const lat = Number(s.lat);
    const lon = Number(s.lon);
    if (!id || seen.has(id) || !Number.isFinite(lat) || !Number.isFinite(lon) || !inBounds(lat, lon)) continue;
    seen.add(id);
    const rawCap = Number(s.capacity);
    const cap = Number.isFinite(rawCap) && rawCap > 0 ? Math.floor(rawCap) : undefined;
    out.push([id, cleanStandName(s.name), lat, lon, cap]);
  }
  return out;
}

export function parseWhiteBikes(rows: WhiteBikesInfo[], statusById: Map<string, any>, feedTs: number, now = Date.now()): Entity[] {
  const out: Entity[] = [];
  for (const [id, rawName, lat, lon, infoCap] of rows) {
    if (!id || !Number.isFinite(lat) || !Number.isFinite(lon) || !inBounds(lat, lon)) continue;
    const name = cleanStandName(rawName);
    const x = statusById.get(id);
    const rep = x && Number(x.last_reported) > 1e9 ? ts(x.last_reported) : undefined;
    const t = rep !== undefined && rep <= now + 5 * 60e3 ? rep : feedTs;

    const bikes = x && typeof x.num_bikes_available === 'number' && Number.isFinite(x.num_bikes_available)
      ? Math.max(0, Math.floor(x.num_bikes_available))
      : 0;
    const disabled = x && typeof x.num_bikes_disabled === 'number' && Number.isFinite(x.num_bikes_disabled)
      ? Math.max(0, Math.floor(x.num_bikes_disabled))
      : undefined;
    const hasDocks = x != null && typeof x.num_docks_available === 'number' && Number.isFinite(x.num_docks_available) && x.num_docks_available >= 0;
    const docks = hasDocks ? Math.floor(x.num_docks_available) : undefined;
    const listedCap = typeof infoCap === 'number' && Number.isFinite(infoCap) && infoCap > 0 ? Math.floor(infoCap) : undefined;
    const openStand = docks === undefined && listedCap === undefined;
    const capacity = docks !== undefined
      ? Math.max(listedCap ?? 0, bikes + docks)
      : Math.max(listedCap ?? 8, bikes);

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
        ...(disabled ? { disabled } : {}),
        ...(docks !== undefined ? { docks } : {}),
        capacity,
        ...(openStand ? { openStand: true } : {}),
        ...(status ? { status } : {}),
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
    const now = Date.now();
    if (!info || now - infoAt >= INFO_TTL_MS) {
      try {
        const d = await ctx.json<any>(`${BASE}/station_information.json`);
        const next = parseStationInformation(d?.data?.stations ?? []);
        if (!next.length) throw new Error('empty WhiteBikes station_information');
        info = next;
        infoAt = now;
      } catch (err) {
        if (!info || !info.length) throw err;
        ctx.log(`whitebikes metadata refresh failed, keeping ${info.length} cached stands: ${(err as Error).message}`);
      }
    }

    const s = await ctx.json<any>(`${BASE}/station_status.json`);
    const by = new Map<string, any>((s?.data?.stations ?? []).map((x: any) => [String(x?.station_id ?? ''), x]));
    const rawFeedTs = ts(s?.last_updated);
    const feed = rawFeedTs !== undefined && rawFeedTs <= now + 5 * 60e3 ? rawFeedTs : now;
    const out = parseWhiteBikes(info, by, feed, now);
    if (!out.length) throw new Error('no WhiteBikes stations in bounds');
    ctx.setEntities(out);
  },
});
