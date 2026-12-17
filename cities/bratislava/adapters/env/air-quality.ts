import { defineAdapter, ts } from '../../../../server/src/core/adapter.ts';
import { readings } from '../../../../server/src/adapters/env/_readings.ts';
import type { Entity } from '../../../../shared/model.ts';

/** Eight Bratislava boroughs sampled from Open-Meteo's European CAMS Air Quality model (CC BY 4.0). */
export const SITES: readonly [id: string, name: string, lat: number, lon: number][] = [
  ['stare-mesto', 'Air quality · Staré Mesto', 48.1438, 17.1082],
  ['petrzalka', 'Air quality · Petržalka', 48.117, 17.108],
  ['ruzinov', 'Air quality · Ružinov', 48.153, 17.155],
  ['karlova-ves', 'Air quality · Karlova Ves', 48.157, 17.055],
  ['raca', 'Air quality · Rača', 48.206, 17.154],
  ['devinska-nova-ves', 'Air quality · Devínska Nová Ves', 48.2089, 16.9731],
  ['podunajske-biskupice', 'Air quality · Podunajské Biskupice', 48.1282, 17.2153],
  ['rusovce', 'Air quality · Rusovce', 48.0535, 17.1525],
];

const LATS = SITES.map((s) => s[2]).join(',');
const LONS = SITES.map((s) => s[3]).join(',');
const FIELDS = [
  'european_aqi',
  'pm2_5',
  'pm10',
  'nitrogen_dioxide',
  'ozone',
  'sulphur_dioxide',
  'carbon_monoxide',
  'dust',
  'aerosol_optical_depth',
  'uv_index',
  'alder_pollen',
  'birch_pollen',
  'grass_pollen',
  'mugwort_pollen',
  'ragweed_pollen',
].join(',');

export const URL = `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${LATS}&longitude=${LONS}&current=${FIELDS}&timeformat=unixtime`;

const POLLEN_TYPES: readonly [key: string, label: string][] = [
  ['alder_pollen', 'Alder'],
  ['birch_pollen', 'Birch'],
  ['grass_pollen', 'Grass'],
  ['mugwort_pollen', 'Mugwort'],
  ['ragweed_pollen', 'Ragweed'],
];

/** Null-safe non-negative numeric parser (avoids JavaScript's `Number(null) === 0` coercion bug). */
function nonNeg(v: unknown, max = 50_000): number | undefined {
  if (v == null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= max ? n : undefined;
}

export function aqiBand(eaqi: number): string {
  if (eaqi <= 20) return 'Good';
  if (eaqi <= 40) return 'Fair';
  if (eaqi <= 60) return 'Moderate';
  if (eaqi <= 80) return 'Poor';
  if (eaqi <= 100) return 'Very poor';
  return 'Extremely poor';
}

/** Identify the pollutant with the highest normalized European AQI sub-index ratio. */
export function dominantPollutant(cur: Record<string, unknown>): string | undefined {
  const candidates: [string, number | undefined, number][] = [
    ['PM2.5', nonNeg(cur.pm2_5), 25],
    ['PM10', nonNeg(cur.pm10), 50],
    ['NO₂', nonNeg(cur.nitrogen_dioxide), 100],
    ['O₃', nonNeg(cur.ozone), 120],
    ['SO₂', nonNeg(cur.sulphur_dioxide), 125],
  ];
  let best: string | undefined;
  let bestRatio = 0;
  for (const [label, val, ref] of candidates) {
    if (val == null) continue;
    const ratio = val / ref;
    if (ratio > bestRatio) {
      bestRatio = ratio;
      best = label;
    }
  }
  return best;
}

export interface BratislavaAirSummary {
  eaqi: number;
  maxEaqi: number;
  meanEaqi: number;
  band: string;
  pm25?: number;
  pm10?: number;
  no2?: number;
  o3?: number;
  so2?: number;
  dominant?: string;
  pollenGrains?: number;
  dominantPollen?: string;
  boroughs: number;
  t: number;
}

export function parseAirQuality(
  raw: unknown,
  now = Date.now(),
): { entities: Entity[]; summary?: BratislavaAirSummary; signature: string } {
  const list: any[] = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  const entities: Entity[] = [];
  const sigParts: string[] = [];

  let centerCur: Record<string, unknown> | undefined;
  let centerEaqi: number | undefined;
  let centerT = 0;
  let centerPollen: number | undefined;
  let centerPollenName: string | undefined;
  let maxEaqi = -Infinity;
  let sumEaqi = 0;

  for (let i = 0; i < SITES.length && i < list.length; i++) {
    const [id, name, lat, lon] = SITES[i];
    const cur = list[i]?.current;
    if (!cur || typeof cur !== 'object') continue;

    const eaqi = nonNeg(cur.european_aqi, 500);
    if (eaqi == null) continue;
    const t = ts(cur.time) ?? now;

    const pm25 = nonNeg(cur.pm2_5, 2000);
    const pm10 = nonNeg(cur.pm10, 3000);
    const no2 = nonNeg(cur.nitrogen_dioxide, 2000);
    const o3 = nonNeg(cur.ozone, 2000);
    const so2 = nonNeg(cur.sulphur_dioxide, 2000);
    const co = nonNeg(cur.carbon_monoxide, 50_000);
    const dust = nonNeg(cur.dust, 5000);
    const aod = nonNeg(cur.aerosol_optical_depth, 10);
    const uv = nonNeg(cur.uv_index, 25);

    let pollenSum = 0;
    let hasPollen = false;
    let topPollenName: string | undefined;
    let topPollenVal = 0;
    for (const [pkey, plabel] of POLLEN_TYPES) {
      const pv = nonNeg(cur[pkey], 10_000);
      if (pv != null) {
        hasPollen = true;
        pollenSum += pv;
        if (pv > topPollenVal) {
          topPollenVal = pv;
          topPollenName = plabel;
        }
      }
    }

    const rows: [string, number, string][] = [['European AQI', eaqi, 'EAQI']];
    if (pm25 != null) rows.push(['PM2.5', pm25, 'µg/m³']);
    if (pm10 != null) rows.push(['PM10', pm10, 'µg/m³']);
    if (no2 != null) rows.push(['NO₂', no2, 'µg/m³']);
    if (o3 != null) rows.push(['O₃', o3, 'µg/m³']);
    if (so2 != null) rows.push(['SO₂', so2, 'µg/m³']);
    if (co != null) rows.push(['CO', co, 'µg/m³']);
    if (dust != null && dust > 0) rows.push(['Dust', dust, 'µg/m³']);
    if (aod != null) rows.push(['Aerosol depth', aod, 'AOD']);
    if (uv != null) rows.push(['UV index', uv, '']);
    if (hasPollen && pollenSum > 0) rows.push(['Pollen', +pollenSum.toFixed(1), 'grains/m³']);

    const dominant = dominantPollutant(cur);
    const band = aqiBand(eaqi);
    maxEaqi = Math.max(maxEaqi, eaqi);
    sumEaqi += eaqi;
    sigParts.push(`${id}:${t}:${Math.round(eaqi)}:${pm25 ?? ''}`);

    if (centerEaqi == null || id === 'stare-mesto') {
      centerCur = cur;
      centerEaqi = eaqi;
      centerT = t;
      centerPollen = hasPollen ? +pollenSum.toFixed(1) : undefined;
      centerPollenName = topPollenName;
    }

    entities.push({
      id: 'bratislava-air-quality:' + id,
      kind: 'sensor',
      source: 'bratislava-air-quality',
      basis: 'estimated',
      label: name,
      lat,
      lon,
      t,
      props: {
        readings: readings(rows),
        band,
        ...(dominant ? { dominantPollutant: dominant } : {}),
        ...(topPollenName ? { dominantPollen: topPollenName } : {}),
        status: `${Math.round(eaqi)} EAQI (${band}${dominant && eaqi > 40 ? ` · ${dominant}` : ''})`,
        url: 'https://open-meteo.com/en/docs/air-quality-api',
      },
    });
  }

  const summary: BratislavaAirSummary | undefined =
    centerEaqi != null && entities.length > 0
      ? {
          eaqi: centerEaqi,
          maxEaqi,
          meanEaqi: +(sumEaqi / entities.length).toFixed(1),
          band: aqiBand(centerEaqi),
          pm25: centerCur ? nonNeg(centerCur.pm2_5, 2000) : undefined,
          pm10: centerCur ? nonNeg(centerCur.pm10, 3000) : undefined,
          no2: centerCur ? nonNeg(centerCur.nitrogen_dioxide, 2000) : undefined,
          o3: centerCur ? nonNeg(centerCur.ozone, 2000) : undefined,
          so2: centerCur ? nonNeg(centerCur.sulphur_dioxide, 2000) : undefined,
          dominant: centerCur ? dominantPollutant(centerCur) : undefined,
          ...(centerPollen != null && centerPollen > 0 ? { pollenGrains: centerPollen } : {}),
          ...(centerPollenName ? { dominantPollen: centerPollenName } : {}),
          boroughs: entities.length,
          t: centerT,
        }
      : undefined;

  return { entities, summary, signature: sigParts.join('|') };
}

let lastAirSignature = '';
let lastAirEmitAt = 0;

export function resetAirQualityMemo(): void {
  lastAirSignature = '';
  lastAirEmitAt = 0;
}

export default defineAdapter({
  id: 'bratislava-air-quality',
  intervalMs: 15 * 60e3,
  staleAfterMs: 2 * 3600e3,
  async poll(ctx) {
    const now = Date.now();
    const raw = await ctx.json<unknown>(URL);
    const { entities, summary, signature } = parseAirQuality(raw, now);
    if (!entities.length) throw new Error('no Bratislava air quality readings');

    // CAMS model updates hourly: skip redundant store writes when the hourly run signature is unchanged
    if (signature && signature === lastAirSignature && now - lastAirEmitAt < 45 * 60e3 && ctx.getEnv('bratislavaAir')) {
      return;
    }
    lastAirSignature = signature;
    lastAirEmitAt = now;

    if (summary) {
      const { t, ...envValue } = summary;
      ctx.env('bratislavaAir', envValue, t, 'estimated');
    }
    ctx.setEntities(entities);
  },
});
