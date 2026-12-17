import { defineAdapter, plain } from '../../../../server/src/core/adapter.ts';
import { readings } from '../../../../server/src/adapters/env/_readings.ts';
import { inBounds, type Entity } from '../../../../shared/model.ts';

const ARCGIS_ORG = 'https://services8.arcgis.com/pRlN1m0su5BYaFAS/arcgis/rest/services';

const SERVICES = {
  cyclists: `${ARCGIS_ORG}/Po%C4%8Det_prejazdov_cyklistov_pod%C4%BEa_s%C4%8D%C3%ADta%C4%8Dov_za_hodinu_-_test/FeatureServer/0/query`,
  pedestrians: `${ARCGIS_ORG}/Po%C4%8Det_prech%C3%A1dzaj%C3%BAcich_chodcov_pod%C4%BEa_s%C4%8D%C3%ADta%C4%8Dov_za_hodinu_-_test/FeatureServer/0/query`,
  vehicles: `${ARCGIS_ORG}/Po%C4%8Det_prejazdov_vozidiel_pod%C4%BEa_s%C4%8D%C3%ADta%C4%8Dov_za_hodinu_-_test/FeatureServer/0/query`,
} as const;

export type MobilityMode = keyof typeof SERVICES;

export interface ArcgisCounterStatRow {
  NAZOV?: string;
  ZEMEPISNA_SIRKA?: number;
  ZEMEPISNA_DLZKA?: number;
  sum_do?: number | null;
  sum_z?: number | null;
  last_t?: number | null;
}

const MAX_TS_QUERY =
  '?where=1%3D1&outStatistics=' +
  encodeURIComponent(
    JSON.stringify([
      { statisticType: 'max', onStatisticField: 'DATUM_A_CAS', outStatisticFieldName: 'max_t' },
      { statisticType: 'count', onStatisticField: 'DATUM_A_CAS', outStatisticFieldName: 'row_cnt' },
    ]),
  ) +
  '&f=json';

const GROUP_STATS = encodeURIComponent(
  JSON.stringify([
    { statisticType: 'sum', onStatisticField: 'POCET_DO', outStatisticFieldName: 'sum_do' },
    { statisticType: 'sum', onStatisticField: 'POCET_Z', outStatisticFieldName: 'sum_z' },
    { statisticType: 'max', onStatisticField: 'DATUM_A_CAS', outStatisticFieldName: 'last_t' },
  ]),
);

/** Format epoch ms as ArcGIS SQL-92 UTC timestamp literal ('YYYY-MM-DD HH:MM:SS'). */
export function formatArcgisUtcTimestamp(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 19).replace('T', ' ');
}

/** Normalize counter titles like '#1 - Starý Most' into stable slug + display label. */
export function normalizeCounterLabel(raw: unknown): { slug: string; name: string } {
  const cleaned = plain(String(raw ?? '').normalize('NFC'), 90).trim();
  const m = /^#?(\d+)\s*[-–:]\s*(.+)$/.exec(cleaned);
  const name = (m ? m[2].trim() : cleaned) || 'Counter';
  const numPart = m ? `${m[1]}-` : '';
  const slugBase = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return {
    slug: `${numPart}${slugBase || 'site'}`.slice(0, 48),
    name,
  };
}

/** Merge aggregated 24-hour cyclist, pedestrian and vehicle counter rows into sensor entities. */
export function mergeMobilityCounters(
  byMode: Partial<Record<MobilityMode, ArcgisCounterStatRow[]>>,
  latestTs: number,
): { entities: Entity[]; summary: { counters: number; cyclists24h: number; pedestrians24h: number; vehicles24h: number; latestTs: number } } {
  interface Acc {
    slug: string;
    name: string;
    lat: number;
    lon: number;
    t: number;
    cyclists?: number;
    pedestrians?: number;
    vehicles?: number;
  }

  const acc = new Map<string, Acc>();
  for (const mode of ['cyclists', 'pedestrians', 'vehicles'] as const) {
    for (const r of byMode[mode] ?? []) {
      const lat = Number(r?.ZEMEPISNA_SIRKA);
      const lon = Number(r?.ZEMEPISNA_DLZKA);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || !inBounds(lat, lon)) continue;
      const { slug, name } = normalizeCounterLabel(r?.NAZOV);
      const doCnt = Number.isFinite(Number(r?.sum_do)) ? Math.max(0, Math.round(Number(r?.sum_do))) : 0;
      const zCnt = Number.isFinite(Number(r?.sum_z)) ? Math.max(0, Math.round(Number(r?.sum_z))) : 0;
      const total = doCnt + zCnt;
      const rowTs = Number.isFinite(Number(r?.last_t)) && Number(r?.last_t) > 1e11 ? Number(r?.last_t) : latestTs;

      let cur = acc.get(slug);
      if (!cur) {
        cur = { slug, name, lat, lon, t: rowTs };
        acc.set(slug, cur);
      } else if (rowTs > cur.t) {
        cur.t = rowTs;
      }
      cur[mode] = (cur[mode] ?? 0) + total;
    }
  }

  const entities: Entity[] = [];
  let cyclists24h = 0;
  let pedestrians24h = 0;
  let vehicles24h = 0;

  for (const c of acc.values()) {
    const rows: [string, number, string][] = [];
    const statusParts: string[] = [];
    if (c.cyclists !== undefined) {
      rows.push(['Cyclists (24h)', c.cyclists, '/24h']);
      cyclists24h += c.cyclists;
      if (c.cyclists > 0) statusParts.push(`${c.cyclists.toLocaleString('en-US')} bikes`);
    }
    if (c.pedestrians !== undefined) {
      rows.push(['Pedestrians (24h)', c.pedestrians, '/24h']);
      pedestrians24h += c.pedestrians;
      if (c.pedestrians > 0) statusParts.push(`${c.pedestrians.toLocaleString('en-US')} pedestrians`);
    }
    if (c.vehicles !== undefined && c.vehicles > 0) {
      rows.push(['Vehicles (24h)', c.vehicles, '/24h']);
      vehicles24h += c.vehicles;
      statusParts.push(`${c.vehicles.toLocaleString('en-US')} vehicles`);
    }
    if (!rows.length) continue;

    entities.push({
      id: 'ba-mobility-counters:' + c.slug,
      kind: 'sensor',
      source: 'ba-mobility-counters',
      basis: 'observed',
      label: `Mobility counter · ${c.name}`,
      lat: c.lat,
      lon: c.lon,
      t: c.t,
      props: {
        readings: readings(rows),
        cyclists24h: c.cyclists ?? 0,
        pedestrians24h: c.pedestrians ?? 0,
        vehicles24h: c.vehicles ?? 0,
        status: statusParts.length ? `${statusParts.join(' · ')} (24h)` : 'Active counter (0 in last 24h)',
        url: 'https://data.bratislava.sk/',
      },
    });
  }

  return {
    entities,
    summary: {
      counters: entities.length,
      cyclists24h,
      pedestrians24h,
      vehicles24h,
      latestTs,
    },
  };
}

/**
 * Automated Bratislava cycling, pedestrian and vehicle counters from City of Bratislava Open Data
 * (data.bratislava.sk ArcGIS FeatureServer, CC BY 4.0, zero API key).
 */
export default defineAdapter({
  id: 'ba-mobility-counters',
  intervalMs: 30 * 60e3,
  staleAfterMs: 4 * 3600e3,
  async poll(ctx) {
    const maxChecks = await Promise.allSettled([
      ctx.json<any>(SERVICES.cyclists + MAX_TS_QUERY, { timeoutMs: 25e3 }),
      ctx.json<any>(SERVICES.pedestrians + MAX_TS_QUERY, { timeoutMs: 25e3 }),
      ctx.json<any>(SERVICES.vehicles + MAX_TS_QUERY, { timeoutMs: 25e3 }),
    ]);

    let latestTs = 0;
    const sigParts: string[] = [];
    for (const r of maxChecks) {
      if (r.status === 'fulfilled') {
        const attr = r.value?.features?.[0]?.attributes;
        const t = Number(attr?.max_t);
        const cnt = Number(attr?.row_cnt ?? 0);
        if (Number.isFinite(t) && t > latestTs) latestTs = t;
        sigParts.push(`${Number.isFinite(t) ? t : 0}:${Number.isFinite(cnt) ? cnt : 0}`);
      } else {
        sigParts.push('err');
      }
    }
    if (!latestTs) throw new Error('no timestamp returned from Bratislava mobility counters');

    // Include both max_t and total row count across all 3 services so staggered counter uploads in the same hour re-aggregate
    const versionSig = sigParts.join('|');
    if (!versionSig.includes('err') && ctx.cacheGet<string>('versionSig') === versionSig) {
      const cached = ctx.cacheGet<Entity[]>('entities');
      const cachedSummary = ctx.cacheGet<any>('summary');
      if (cached?.length) {
        if (cachedSummary) ctx.env('mobilityCounters', cachedSummary, latestTs, 'observed');
        ctx.setEntities(cached);
        return;
      }
    }

    // Aggregate rolling 24-hour window (latestTs - 23h .. latestTs) server-side via ArcGIS outStatistics
    const fromSql = formatArcgisUtcTimestamp(latestTs - 23 * 3600e3);
    const where = encodeURIComponent(`DATUM_A_CAS >= TIMESTAMP '${fromSql}'`);
    const suffix = `?where=${where}&groupByFieldsForStatistics=NAZOV,ZEMEPISNA_SIRKA,ZEMEPISNA_DLZKA&outStatistics=${GROUP_STATS}&f=json`;

    const [cycRes, pedRes, vehRes] = await Promise.allSettled([
      ctx.json<any>(SERVICES.cyclists + suffix, { timeoutMs: 30e3 }),
      ctx.json<any>(SERVICES.pedestrians + suffix, { timeoutMs: 30e3 }),
      ctx.json<any>(SERVICES.vehicles + suffix, { timeoutMs: 30e3 }),
    ]);

    const extract = (res: PromiseSettledResult<any>): ArcgisCounterStatRow[] =>
      res.status === 'fulfilled' && Array.isArray(res.value?.features)
        ? res.value.features.map((f: any) => f?.attributes).filter(Boolean)
        : [];

    const { entities, summary } = mergeMobilityCounters(
      {
        cyclists: extract(cycRes),
        pedestrians: extract(pedRes),
        vehicles: extract(vehRes),
      },
      latestTs,
    );

    if (!entities.length) throw new Error('no Bratislava mobility counters in bounds');
    if (!versionSig.includes('err')) ctx.cacheSet('versionSig', versionSig, 6 * 3600e3);
    ctx.cacheSet('entities', entities, 6 * 3600e3);
    ctx.cacheSet('summary', summary, 6 * 3600e3);
    ctx.env('mobilityCounters', summary, latestTs, 'observed');
    ctx.setEntities(entities);
  },
});
