import { defineAdapter, ts } from '../../../../server/src/core/adapter.ts';
import { readings } from '../../../../server/src/adapters/env/_readings.ts';
import { inBounds, type Entity } from '../../../../shared/model.ts';

/**
 * Live Bratislava urban-to-Carpathian microclimate, topsoil moisture, soil temperature,
 * solar irradiance, and forest-drought vapour pressure deficit across 6 distinct ecological zones
 * from Open-Meteo's high-resolution European forecast grid (CC BY 4.0, no API key).
 */
export interface MicroclimateZone {
  id: string;
  label: string;
  zone: 'hilltop-forest' | 'steppe-ridge' | 'urban-core' | 'floodplain' | 'lake';
  lat: number;
  lon: number;
}

export const ZONES: readonly MicroclimateZone[] = [
  {
    id: 'kamzik-forest',
    label: 'Microclimate · Kamzík Forest (Little Carpathians)',
    zone: 'hilltop-forest',
    lat: 48.1835,
    lon: 17.0948,
  },
  {
    id: 'devinska-kobyla',
    label: 'Microclimate · Devínska Kobyla',
    zone: 'steppe-ridge',
    lat: 48.1904,
    lon: 16.9955,
  },
  {
    id: 'old-town-core',
    label: 'Microclimate · Staré Mesto Urban Core',
    zone: 'urban-core',
    lat: 48.1438,
    lon: 17.1082,
  },
  {
    id: 'sad-janka-krala',
    label: 'Microclimate · Sad Janka Kráľa Floodplain',
    zone: 'floodplain',
    lat: 48.1355,
    lon: 17.1172,
  },
  {
    id: 'zlate-piesky',
    label: 'Microclimate · Zlaté piesky Lake',
    zone: 'lake',
    lat: 48.1862,
    lon: 17.1872,
  },
  {
    id: 'rusovce-floodplain',
    label: 'Microclimate · Rusovce Danube Meadows',
    zone: 'floodplain',
    lat: 48.0535,
    lon: 17.1525,
  },
];

const LATS = ZONES.map((z) => z.lat).join(',');
const LONS = ZONES.map((z) => z.lon).join(',');
const FIELDS = [
  'temperature_2m',
  'relative_humidity_2m',
  'apparent_temperature',
  'shortwave_radiation',
  'direct_radiation',
  'soil_temperature_0cm',
  'soil_moisture_0_to_1cm',
  'vapour_pressure_deficit',
].join(',');

export const URL = `https://api.open-meteo.com/v1/forecast?latitude=${LATS}&longitude=${LONS}&current=${FIELDS}&timeformat=unixtime`;

function bounded(v: unknown, min: number, max: number): number | undefined {
  if (v == null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : undefined;
}

export function soilMoistureState(m3m3: number): string {
  if (m3m3 < 0.12) return 'dry soil';
  if (m3m3 < 0.25) return 'moist soil';
  if (m3m3 < 0.38) return 'wet soil';
  return 'saturated soil';
}

export interface MicroclimateSummary {
  urbanTempC?: number;
  hilltopTempC?: number;
  /** Positive when Staré Mesto urban core is warmer than Kamzík forest; negative during valley cold-pool inversions */
  urbanHeatDeltaC?: number;
  meanSoilMoisture?: number;
  maxSolarWm2?: number;
  maxVpdKpa?: number;
  zones: number;
  t: number;
}

export function parseMicroclimate(
  raw: unknown,
  now = Date.now(),
): { entities: Entity[]; summary?: MicroclimateSummary; signature: string } {
  const list: any[] = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  const entities: Entity[] = [];
  const sigParts: string[] = [];

  let urbanTempC: number | undefined;
  let hilltopTempC: number | undefined;
  let soilMoistureSum = 0;
  let soilMoistureCount = 0;
  let maxSolar = 0;
  let hasSolar = false;
  let maxVpd = 0;
  let hasVpd = false;
  let latestT = 0;

  for (let i = 0; i < ZONES.length && i < list.length; i++) {
    const z = ZONES[i];
    if (!inBounds(z.lat, z.lon)) continue;
    const item = list[i];
    const cur = item?.current;
    if (!cur || typeof cur !== 'object') continue;

    const airTemp = bounded(cur.temperature_2m, -50, 60);
    const soilTemp = bounded(cur.soil_temperature_0cm, -40, 70);
    if (airTemp == null && soilTemp == null) continue;

    const t = ts(cur.time) ?? now;
    if (t > latestT) latestT = t;

    const apparent = bounded(cur.apparent_temperature, -60, 70);
    const rh = bounded(cur.relative_humidity_2m, 0, 100);
    const soilMoist = bounded(cur.soil_moisture_0_to_1cm, 0, 1);
    const solar = bounded(cur.shortwave_radiation, 0, 1500);
    const direct = bounded(cur.direct_radiation, 0, 1500);
    const vpd = bounded(cur.vapour_pressure_deficit, 0, 15);
    const elev = bounded(item?.elevation, 80, 800);

    const rows: [string, number, string][] = [];
    if (airTemp != null) rows.push(['Air temperature', airTemp, '°C']);
    if (apparent != null) rows.push(['Apparent temp', apparent, '°C']);
    if (soilTemp != null) rows.push(['Soil temp (0 cm)', soilTemp, '°C']);
    if (soilMoist != null) rows.push(['Soil moisture', soilMoist, 'm³/m³']);
    if (rh != null) rows.push(['Humidity', Math.round(rh), '%']);
    if (solar != null) rows.push(['Solar radiation', Math.round(solar), 'W/m²']);
    if (direct != null && direct > 0) rows.push(['Direct sun', Math.round(direct), 'W/m²']);
    if (vpd != null) rows.push(['Vapour deficit', vpd, 'kPa']);

    if (z.id === 'old-town-core' && airTemp != null) urbanTempC = airTemp;
    if (z.id === 'kamzik-forest' && airTemp != null) hilltopTempC = airTemp;
    if (soilMoist != null) {
      soilMoistureSum += soilMoist;
      soilMoistureCount++;
    }
    if (solar != null) {
      hasSolar = true;
      if (solar > maxSolar) maxSolar = solar;
    }
    if (vpd != null) {
      hasVpd = true;
      if (vpd > maxVpd) maxVpd = vpd;
    }

    const statusBits = [
      airTemp != null ? `${airTemp.toFixed(1)} °C` : undefined,
      soilTemp != null ? `soil ${soilTemp.toFixed(1)} °C` : undefined,
      soilMoist != null ? soilMoistureState(soilMoist) : undefined,
    ].filter(Boolean);

    sigParts.push(`${z.id}:${t}:${airTemp ?? ''}:${soilMoist ?? ''}`);

    entities.push({
      id: 'bratislava-microclimate:' + z.id,
      kind: 'sensor',
      source: 'bratislava-microclimate',
      basis: 'estimated',
      label: z.label,
      lat: z.lat,
      lon: z.lon,
      ...(elev != null ? { alt: Math.round(elev) } : {}),
      t,
      props: {
        zone: z.zone,
        ...(elev != null ? { elevationM: Math.round(elev) } : {}),
        ...(soilMoist != null ? { soilState: soilMoistureState(soilMoist) } : {}),
        status: statusBits.join(' · '),
        readings: readings(rows),
        url: 'https://open-meteo.com/en/docs',
      },
    });
  }

  const summary: MicroclimateSummary | undefined = entities.length
    ? {
        ...(urbanTempC != null ? { urbanTempC } : {}),
        ...(hilltopTempC != null ? { hilltopTempC } : {}),
        ...(urbanTempC != null && hilltopTempC != null
          ? { urbanHeatDeltaC: +(urbanTempC - hilltopTempC).toFixed(2) }
          : {}),
        ...(soilMoistureCount > 0 ? { meanSoilMoisture: +(soilMoistureSum / soilMoistureCount).toFixed(3) } : {}),
        ...(hasSolar ? { maxSolarWm2: Math.round(maxSolar) } : {}),
        ...(hasVpd ? { maxVpdKpa: +maxVpd.toFixed(2) } : {}),
        zones: entities.length,
        t: latestT || now,
      }
    : undefined;

  return { entities, summary, signature: sigParts.join('|') };
}

let lastMicroSignature = '';
let lastMicroEmitAt = 0;

export function resetMicroclimateMemo(): void {
  lastMicroSignature = '';
  lastMicroEmitAt = 0;
}

export default defineAdapter({
  id: 'bratislava-microclimate',
  intervalMs: 15 * 60e3,
  staleAfterMs: 2 * 3600e3,
  async poll(ctx) {
    const now = Date.now();
    const raw = await ctx.json<unknown>(URL, { timeoutMs: 12_000 });
    const { entities, summary, signature } = parseMicroclimate(raw, now);
    if (!entities.length) throw new Error('no Bratislava microclimate readings');

    if (
      signature &&
      signature === lastMicroSignature &&
      now - lastMicroEmitAt < 45 * 60e3 &&
      ctx.getEnv('bratislavaMicroclimate')
    ) {
      return;
    }
    lastMicroSignature = signature;
    lastMicroEmitAt = now;

    if (summary) {
      const { t, ...val } = summary;
      ctx.env('bratislavaMicroclimate', val, t, 'estimated');
    }
    ctx.setEntities(entities);
  },
});
