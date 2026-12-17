import { defineAdapter, ts } from '../../../../server/src/core/adapter.ts';
import { readings } from '../../../../server/src/adapters/env/_readings.ts';
import { inBounds, type Entity } from '../../../../shared/model.ts';

/**
 * Live Danube & Morava river discharge (m³/s) and 5-day flood-wave forecast from Copernicus
 * Emergency Management Service GloFAS v4 via Open-Meteo Flood API (CC BY 4.0, no API key).
 * Complements Pegelalarm stage gauges, which report water height (cm) without discharge in Slovakia.
 */
export interface DischargePoint {
  id: string;
  label: string;
  waterway: string;
  /** Map pin coordinates inside Bratislava city bounds */
  lat: number;
  lon: number;
  /** GloFAS 0.05° mainstem river-channel cell coordinates */
  gridLat: number;
  gridLon: number;
}

export const DISCHARGE_POINTS: readonly DischargePoint[] = [
  {
    id: 'danube-bratislava',
    label: 'River discharge · Danube at Bratislava',
    waterway: 'Danube',
    lat: 48.1388,
    lon: 17.1145,
    gridLat: 48.125,
    gridLon: 17.075,
  },
  {
    id: 'danube-devin',
    label: 'River discharge · Danube at Devín Gate',
    waterway: 'Danube',
    lat: 48.1728,
    lon: 16.9785,
    gridLat: 48.175,
    gridLon: 16.925,
  },
  {
    id: 'danube-cunovo',
    label: 'River discharge · Danube at Čunovo',
    waterway: 'Danube',
    lat: 48.0342,
    lon: 17.2323,
    gridLat: 48.025,
    gridLon: 17.225,
  },
  {
    id: 'morava-devin',
    label: 'River discharge · Morava at Devín',
    waterway: 'Morava',
    lat: 48.1775,
    lon: 16.9762,
    gridLat: 48.225,
    gridLon: 16.925,
  },
];

const GRID_LATS = DISCHARGE_POINTS.map((p) => p.gridLat).join(',');
const GRID_LONS = DISCHARGE_POINTS.map((p) => p.gridLon).join(',');
const DAILY_FIELDS = [
  'river_discharge',
  'river_discharge_mean',
  'river_discharge_median',
  'river_discharge_max',
  'river_discharge_p75',
].join(',');

export const URL = `https://flood-api.open-meteo.com/v1/flood?latitude=${GRID_LATS}&longitude=${GRID_LONS}&daily=${DAILY_FIELDS}&past_days=1&forecast_days=5&timeformat=unixtime`;

function posFinite(v: unknown, max = 50_000): number | undefined {
  if (v == null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= max ? n : undefined;
}

export interface DanubeDischargeSummary {
  dischargeM3s: number;
  medianM3s?: number;
  pctOfMedian?: number;
  peak5dM3s: number;
  moravaM3s?: number;
  trend: 'rising' | 'falling' | 'steady';
  t: number;
}

export function parseDanubeDischarge(
  raw: unknown,
  now = Date.now(),
): { entities: Entity[]; summary?: DanubeDischargeSummary } {
  const list: any[] = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  const entities: Entity[] = [];

  let mainSummary: Omit<DanubeDischargeSummary, 'moravaM3s'> | undefined;
  let moravaQ: number | undefined;

  for (let i = 0; i < DISCHARGE_POINTS.length && i < list.length; i++) {
    const pt = DISCHARGE_POINTS[i];
    if (!inBounds(pt.lat, pt.lon)) continue;
    const daily = list[i]?.daily;
    const times: unknown[] = Array.isArray(daily?.time) ? daily.time : [];
    const qs: unknown[] = Array.isArray(daily?.river_discharge) ? daily.river_discharge : [];
    if (!times.length || !qs.length) continue;

    // Pick the daily slot closest to <= now (today's UTC step, typically index 1 when past_days=1)
    let todayIdx = 0;
    for (let k = 0; k < times.length && k < qs.length; k++) {
      const kt = ts(times[k]);
      if (kt != null && kt <= now + 12 * 3600e3 && posFinite(qs[k]) != null) {
        todayIdx = k;
      }
    }

    const qToday = posFinite(qs[todayIdx]);
    if (qToday == null) continue;
    const t = ts(times[todayIdx]) ?? now;

    const medians: unknown[] = Array.isArray(daily?.river_discharge_median) ? daily.river_discharge_median : [];
    const maxes: unknown[] = Array.isArray(daily?.river_discharge_max) ? daily.river_discharge_max : [];
    const p75s: unknown[] = Array.isArray(daily?.river_discharge_p75) ? daily.river_discharge_p75 : [];

    const median = posFinite(medians[todayIdx]);
    const p75 = posFinite(p75s[todayIdx]);
    const pctOfMedian = median && median > 0 ? Math.round((qToday / median) * 100) : undefined;

    let peak5d = qToday;
    for (let k = todayIdx; k < qs.length; k++) {
      const fk = posFinite(maxes[k]) ?? posFinite(qs[k]);
      if (fk != null && fk > peak5d) peak5d = fk;
    }

    const qPrev = todayIdx > 0 ? posFinite(qs[todayIdx - 1]) : undefined;
    const qNext = todayIdx + 1 < qs.length ? posFinite(qs[todayIdx + 1]) : undefined;
    const refDelta = qNext != null ? qNext - qToday : qPrev != null ? qToday - qPrev : 0;
    const relChange = qToday > 0 ? refDelta / qToday : 0;
    const trend: 'rising' | 'falling' | 'steady' =
      relChange > 0.04 ? 'rising' : relChange < -0.04 ? 'falling' : 'steady';

    const rows: [string, number, string][] = [['Discharge', qToday, 'm³/s']];
    if (median != null) rows.push(['Seasonal median', median, 'm³/s']);
    if (pctOfMedian != null) rows.push(['Of seasonal median', pctOfMedian, '%']);
    rows.push(['5-day forecast peak', peak5d, 'm³/s']);
    if (p75 != null) rows.push(['75th percentile', p75, 'm³/s']);

    const flowBand =
      pctOfMedian != null && pctOfMedian >= 150
        ? ' · high flow'
        : pctOfMedian != null && pctOfMedian <= 65
          ? ' · low flow'
          : '';

    entities.push({
      id: 'bratislava-danube-discharge:' + pt.id,
      kind: 'gauge',
      source: 'bratislava-danube-discharge',
      basis: 'estimated',
      label: pt.label,
      lat: pt.lat,
      lon: pt.lon,
      t,
      props: {
        waterway: pt.waterway,
        dischargeM3s: +qToday.toFixed(1),
        ...(median != null ? { medianM3s: +median.toFixed(1) } : {}),
        ...(pctOfMedian != null ? { pctOfMedian } : {}),
        peak5dM3s: +peak5d.toFixed(1),
        trend,
        status: `${Math.round(qToday)} m³/s (${trend}${flowBand})`,
        readings: readings(rows),
        provider: 'Copernicus EMS GloFAS v4 / Open-Meteo',
        url: 'https://open-meteo.com/en/docs/flood-api',
      },
    });

    if (pt.id === 'danube-bratislava') {
      mainSummary = {
        dischargeM3s: +qToday.toFixed(1),
        ...(median != null ? { medianM3s: +median.toFixed(1) } : {}),
        ...(pctOfMedian != null ? { pctOfMedian } : {}),
        peak5dM3s: +peak5d.toFixed(1),
        trend,
        t,
      };
    } else if (pt.id === 'morava-devin') {
      moravaQ = +qToday.toFixed(1);
    }
  }

  const summary: DanubeDischargeSummary | undefined = mainSummary
    ? { ...mainSummary, ...(moravaQ != null ? { moravaM3s: moravaQ } : {}) }
    : undefined;

  return { entities, summary };
}

export default defineAdapter({
  id: 'bratislava-danube-discharge',
  intervalMs: 60 * 60e3,
  staleAfterMs: 6 * 3600e3,
  async poll(ctx) {
    const raw = await ctx.json<unknown>(URL, { timeoutMs: 12_000 });
    const { entities, summary } = parseDanubeDischarge(raw);
    if (!entities.length) throw new Error('no Bratislava GloFAS river discharge readings');
    if (summary) {
      const { t, ...val } = summary;
      ctx.env('danubeDischarge', val, t, 'estimated');
    }
    ctx.setEntities(entities);
  },
});
