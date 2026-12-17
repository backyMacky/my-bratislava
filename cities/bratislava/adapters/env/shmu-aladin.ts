import { defineAdapter } from '../../../../server/src/core/adapter.ts';
import { readings } from '../../../../server/src/adapters/env/_readings.ts';
import type { Entity } from '../../../../shared/model.ts';

/** SHMÚ ALADIN 4.5 km 87L Bratislava stations (no API key; upstream rate limit 10 req/min). */
export const STATIONS: readonly [id: number, name: string, lat: number, lon: number][] = [
  [32737, 'SHMÚ ALADIN · Bratislava centrum', 48.156, 17.105],
  [31357, 'SHMÚ ALADIN · Bratislava letisko', 48.172, 17.2],
  [31176, 'SHMÚ ALADIN · Koliba', 48.168, 17.106],
  [31175, 'SHMÚ ALADIN · Lamač', 48.195, 17.052],
];

const CARDINALS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;
const STATION_TIMEOUT_MS = 10_000;
const MAX_FALLBACK_AGE_MS = 2 * 3600e3;
const MAX_STALE_MODEL_SEC = 12 * 3600;

/** Null-safe bounded finite number helper (prevents `Number(null) === 0`). */
function finiteIn(v: unknown, min: number, max: number): number | undefined {
  if (v == null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : undefined;
}

export function windCardinal(deg: number): string {
  const norm = ((deg % 360) + 360) % 360;
  return CARDINALS[Math.round(norm / 45) % 8];
}

/** WMO wind-chill below 10 °C with wind >= 4.8 km/h; Steadman wind adjustment above. */
export function computeFeelsLikeC(tempC: number, windMps?: number): number {
  if (windMps == null || windMps < 0.5) return +tempC.toFixed(1);
  const vKmh = windMps * 3.6;
  if (tempC <= 10 && vKmh >= 4.8) {
    const v16 = vKmh ** 0.16;
    const wc = 13.12 + 0.6215 * tempC - 11.37 * v16 + 0.3965 * tempC * v16;
    return +wc.toFixed(1);
  }
  const apparent = tempC - 0.25 * Math.max(0, windMps - 1);
  return +apparent.toFixed(1);
}

/** Validate and normalize a single SHMÚ ALADIN station payload into a gauge entity. */
export function parseAladinStation(
  d: any,
  station: readonly [id: number, name: string, lat: number, lon: number],
  now = Date.now(),
): Entity | undefined {
  const [sid, name, lat, lon] = station;
  if (!d || typeof d !== 'object') return undefined;
  if (d.source_meta?.is_stale === true && Number(d.source_meta?.age_seconds) > MAX_STALE_MODEL_SEC) {
    return undefined;
  }

  const cur = d.current;
  if (!cur?.main || typeof cur.main !== 'object') return undefined;

  const temp = finiteIn(cur.main.temp, -50, 60);
  if (temp == null) return undefined;

  const wind = finiteIn(cur.wind?.speed, 0, 90);
  const gust = finiteIn(cur.wind?.gust, 0, 120);
  const windDeg = finiteIn(cur.wind?.deg, 0, 360);
  const pres = finiteIn(cur.main.pressure ?? cur.main.sea_level, 850, 1100);
  const rain = finiteIn(cur.rain?.['1h'], 0, 300);
  const snow = finiteIn(cur.snow?.['1h'], 0, 300);
  const clouds = finiteIn(cur.clouds?.all, 0, 100);
  const lowClouds = finiteIn(cur.clouds?.low, 0, 100);
  const elevation = finiteIn(d.city?.elevation, 50, 1000);
  const feelsLike = computeFeelsLikeC(temp, wind);

  const dtSec = finiteIn(cur.dt, 1e9, 4e9);
  const t = dtSec != null ? dtSec * 1000 : now;

  const rows: [string, number, string][] = [
    ['Temperature', +temp.toFixed(1), '°C'],
    ['Feels like', feelsLike, '°C'],
  ];
  if (wind != null) rows.push(['Wind', +wind.toFixed(1), 'm/s']);
  if (gust != null) rows.push(['Wind gust', +gust.toFixed(1), 'm/s']);
  if (pres != null) rows.push(['Pressure', Math.round(pres), 'hPa']);
  if (rain != null && rain > 0) rows.push(['Rain (1h)', +rain.toFixed(2), 'mm']);
  if (snow != null && snow > 0) rows.push(['Snow (1h)', +snow.toFixed(2), 'mm']);
  if (clouds != null) rows.push(['Cloud cover', Math.round(clouds), '%']);

  const desc = typeof cur.weather?.[0]?.description === 'string' ? cur.weather[0].description.trim() : undefined;
  const dirLabel = windDeg != null ? windCardinal(windDeg) : undefined;
  const windBit = wind != null ? `${dirLabel ? dirLabel + ' ' : ''}${wind.toFixed(1)} m/s` : undefined;
  const statusParts = [`${temp.toFixed(1)} °C`, desc, windBit].filter(Boolean);

  return {
    id: `shmu-aladin:${sid}`,
    kind: 'gauge',
    lat,
    lon,
    ...(elevation != null ? { alt: elevation } : {}),
    label: name,
    t,
    source: 'shmu-aladin',
    basis: 'estimated',
    props: {
      station: sid,
      model: typeof d.meta?.model === 'string' ? d.meta.model : 'ALADIN SHMU/SK 4.5km',
      ...(typeof d.meta?.runtime === 'string' ? { modelRun: d.meta.runtime } : {}),
      ...(desc ? { conditions: desc } : {}),
      feelsLikeC: feelsLike,
      ...(windDeg != null ? { windDeg: Math.round(windDeg), windDir: dirLabel } : {}),
      ...(lowClouds != null ? { lowCloudsPct: Math.round(lowClouds) } : {}),
      status: statusParts.join(' · '),
      readings: readings(rows),
      url: 'https://www.shmu.sk/en/?page=1&id=meteo_num_mgram',
    },
  };
}

// Bounded fallback cache strictly keyed by the 4 fixed Bratislava station IDs
const lastGoodByStation = new Map<number, { entity: Entity; cachedAt: number }>();

export function resetAladinCache(): void {
  lastGoodByStation.clear();
}

export default defineAdapter({
  id: 'shmu-aladin',
  intervalMs: 15 * 60e3,
  staleAfterMs: 2 * 3600e3,
  async poll(ctx) {
    const now = Date.now();
    const settled = await Promise.allSettled(
      STATIONS.map((st) =>
        ctx.json<any>(`https://shmu.bmikuska.com/api/v1/now?station=${st[0]}`, { timeoutMs: STATION_TIMEOUT_MS }),
      ),
    );

    const out: Entity[] = [];
    let freshCount = 0;

    for (let i = 0; i < STATIONS.length; i++) {
      const st = STATIONS[i];
      const sid = st[0];
      const res = settled[i];
      const parsed = res.status === 'fulfilled' ? parseAladinStation(res.value, st, now) : undefined;

      if (parsed) {
        freshCount++;
        lastGoodByStation.set(sid, { entity: parsed, cachedAt: now });
        out.push(parsed);
        continue;
      }

      const fallback = lastGoodByStation.get(sid);
      if (fallback && now - fallback.cachedAt <= MAX_FALLBACK_AGE_MS) {
        out.push({
          ...fallback.entity,
          props: { ...fallback.entity.props, staleFallback: true },
        });
      }
    }

    if (!out.length || (freshCount === 0 && out.every((e) => now - e.t > MAX_FALLBACK_AGE_MS))) {
      throw new Error('no SHMÚ ALADIN readings');
    }
    ctx.setEntities(out);
  },
});
