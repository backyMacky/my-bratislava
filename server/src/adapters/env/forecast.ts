import { defineAdapter, localTime, localDate } from '../../core/adapter.ts';
import { CENTER } from '../../../../shared/model.ts';
import { CITY } from '../../../../shared/city.ts';
import { condition, type Wx } from './weather.ts';

const TZ_ENC = encodeURIComponent(CITY.tz);
const OM = `https://api.open-meteo.com/v1/forecast?latitude=${CENTER.lat}&longitude=${CENTER.lon}&wind_speed_unit=ms&timeformat=unixtime&timezone=${TZ_ENC}`;
const OM_AIR = `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${CENTER.lat}&longitude=${CENTER.lon}&timeformat=unixtime&current=us_aqi,european_aqi,pm2_5,pm10,ozone,nitrogen_dioxide,sulphur_dioxide,carbon_monoxide,aerosol_optical_depth,dust,uv_index,uv_index_clear_sky&hourly=uv_index&forecast_days=1&timezone=${TZ_ENC}`;
const ICAO = CITY.airport?.icao, AIRPORT_NAME = CITY.airport?.name ?? 'the airport';
/** city.json "areas": the climate-record area and the AirNow reporting area. Without them those parts are left out. */
const CLIMATE = CITY.areas?.climate, AIRNOW = CITY.areas?.airnow;

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const r = (v: number | undefined, n = 1) => {
  if (v === undefined || !Number.isFinite(v)) return undefined;
  const f = 10 ** n;
  return Math.round(v * f) / f;
};
const clamp = (v: unknown, lo: number, hi: number) => {
  const n = num(v);
  return n === undefined ? undefined : n < lo ? lo : n > hi ? hi : n;
};
const nonNeg = (v: unknown, max = 1000) => {
  const n = num(v);
  return n !== undefined && n >= 0 && n <= max ? n : undefined;
};
const clean = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)) as T;

/** WMO weather code (Open-Meteo) → our condition. */
export function wmo(code: number, cloud: number): Wx {
  return condition(code, cloud >= 0.5 && cloud < 0.6 && code < 3 ? 0.6 : cloud);
}

/** RCC-ACIS serves US/territorial stations (`K*`, `P*`, `T*`) or cities with `areas` configured; European ICAOs (`LZIB`, `LOWW`) skip it cleanly. */
export function isUsClimateAirport(icao: string | undefined, hasAreas: boolean): boolean {
  return Boolean(icao && (hasAreas || /^[KPT][A-Z0-9]{3}$/.test(icao)));
}

export function parseForecastHourly(h: any, now: number): any[] {
  if (!h || !Array.isArray(h.time)) return [];
  const hourly: any[] = [];
  const cutoff = now - 3600e3;
  for (let i = 0; i < h.time.length && hourly.length < 48; i++) {
    const t = h.time[i] * 1000;
    if (!Number.isFinite(t) || t < cutoff) continue;
    const c = r((clamp(h.cloud_cover?.[i], 0, 100) ?? 0) / 100, 2)!;
    const tempC = r(num(h.temperature_2m?.[i]), 1);
    const precipMmH = r(nonNeg(h.precipitation?.[i], 500), 2);
    const sn = nonNeg(h.snowfall?.[i], 200);
    const snowMmH = sn === undefined ? undefined : r(sn * 10, 2);
    const windMps = r(nonNeg(h.wind_speed_10m?.[i], 150), 1);
    const rawDir = num(h.wind_direction_10m?.[i]);
    const windDir = rawDir === undefined ? undefined : Math.round(((rawDir % 360) + 360) % 360) % 360;
    const popRaw = clamp(h.precipitation_probability?.[i], 0, 100);
    const pop = popRaw === undefined ? undefined : r(popRaw / 100, 2);
    const row: Record<string, unknown> = { t, cloud: c, wx: wmo(num(h.weather_code?.[i]) ?? 0, c) };
    if (tempC !== undefined) row.tempC = tempC;
    if (precipMmH !== undefined) row.precipMmH = precipMmH;
    if (snowMmH !== undefined) row.snowMmH = snowMmH;
    if (windMps !== undefined) row.windMps = windMps;
    if (windDir !== undefined) row.windDir = windDir;
    if (pop !== undefined) row.pop = pop;
    hourly.push(row);
  }
  return hourly;
}

export const usAqiCategory = (a: number) =>
  ['Good', 'Moderate', 'Unhealthy for sensitive groups', 'Unhealthy', 'Very unhealthy', 'Hazardous'][
    a <= 50 ? 0 : a <= 100 ? 1 : a <= 150 ? 2 : a <= 200 ? 3 : a <= 300 ? 4 : 5
  ];

export const euAqiCategory = (a: number) =>
  ['Good', 'Fair', 'Moderate', 'Poor', 'Very poor', 'Extremely poor'][
    a <= 20 ? 0 : a <= 40 ? 1 : a <= 60 ? 2 : a <= 80 ? 3 : a <= 100 ? 4 : 5
  ];

export function parseOpenMeteoAir(
  d: any,
  stations: { name: string; pollutant: string; aqi: number; category: string; t: number }[] = [],
  airnowArea?: [string, string],
) {
  const c = d?.current;
  if (!c || typeof c.time !== 'number') throw new Error('no current air-quality data');
  let source = 'CAMS model via Open-Meteo';
  let basis: 'observed' | 'estimated' = 'estimated';
  let t = c.time * 1000;
  const usAqi = num(c.us_aqi);
  const europeanAqi = num(c.european_aqi);
  let aqi = usAqi ?? europeanAqi;
  let pm25Aqi: number | undefined;
  let category = usAqi !== undefined ? usAqiCategory(usAqi) : europeanAqi !== undefined ? euAqiCategory(europeanAqi) : undefined;

  if (stations.length && airnowArea) {
    const top = stations.reduce((m, x) => (x.aqi > m.aqi ? x : m));
    aqi = top.aqi;
    category = top.category;
    pm25Aqi = stations.find((x) => x.pollutant === 'PM2.5')?.aqi;
    source = `EPA AirNow (${airnowArea[0]}), with CAMS model concentrations via Open-Meteo`;
    basis = 'observed';
    t = top.t;
  }

  const airPayload = clean({
    aqi,
    category,
    europeanAqi,
    euCategory: europeanAqi !== undefined ? euAqiCategory(europeanAqi) : undefined,
    pm25: r(nonNeg(c.pm2_5, 2000), 1),
    pm10: r(nonNeg(c.pm10, 3000), 1),
    ozone: r(nonNeg(c.ozone, 1000), 1),
    no2: r(nonNeg(c.nitrogen_dioxide, 1000), 1),
    so2: r(nonNeg(c.sulphur_dioxide, 1000), 1),
    co: r(nonNeg(c.carbon_monoxide, 50000), 0),
    pm25Aqi,
    dust: r(nonNeg(c.dust, 5000), 1),
    aod: r(nonNeg(c.aerosol_optical_depth, 10), 3),
    unit: 'µg/m³',
    stations,
    sources: [source],
  });

  let maxUv = -Infinity;
  const uvList = d.hourly?.uv_index;
  if (Array.isArray(uvList)) {
    for (let i = 0; i < uvList.length; i++) {
      const v = nonNeg(uvList[i], 25);
      if (v !== undefined && v > maxUv) maxUv = v;
    }
  }
  const uvPayload = clean({
    uv: r(nonNeg(c.uv_index, 25), 1),
    clearSky: r(nonNeg(c.uv_index_clear_sky, 25), 1),
    maxToday: Number.isFinite(maxUv) ? r(maxUv, 1) : undefined,
    source: 'CAMS model via Open-Meteo',
  });

  const sig = `${t}|${aqi}|${category}|${europeanAqi}|${airPayload.pm25}|${airPayload.pm10}|${airPayload.ozone}|${airPayload.no2}|${airPayload.so2}|${airPayload.co}|${pm25Aqi}|${airPayload.dust}|${airPayload.aod}|${stations.length}|${uvPayload.uv}|${uvPayload.clearSky}|${uvPayload.maxToday}`;
  return { airPayload, uvPayload, t, uvT: c.time * 1000, basis, sig };
}

/** Full-horizon forecast digest covering every hourly row and every history day so mid-horizon updates always re-emit. */
export function forecastSignature(hourly: readonly any[], historyDays: readonly any[], climate?: string): string {
  let sig = climate ?? '';
  for (let i = 0; i < hourly.length; i++) {
    const h = hourly[i];
    sig += `;${h.t},${h.tempC ?? ''},${h.cloud ?? ''},${h.precipMmH ?? ''},${h.snowMmH ?? ''},${h.windMps ?? ''},${h.windDir ?? ''},${h.wx ?? ''},${h.pop ?? ''}`;
  }
  for (let i = 0; i < historyDays.length; i++) {
    const d = historyDays[i];
    sig += `|${d.date},${d.minC ?? ''},${d.maxC ?? ''},${d.precipMm ?? ''},${d.snowMm ?? ''},${d.snowDepthMm ?? ''},${d.trace ?? ''},${d.source ?? ''}`;
  }
  return sig;
}

let lastForecastSig = '';
let lastAirSig = '';

export function resetForecastStateForTest(): void {
  lastForecastSig = '';
  lastAirSig = '';
}

export const forecastAdapter = defineAdapter({
  id: 'weather-forecast',
  intervalMs: 30 * 60e3,
  async poll(ctx) {
    const d = await ctx.json(OM + '&forecast_days=4&past_days=10&hourly=temperature_2m,cloud_cover,precipitation,snowfall,wind_speed_10m,wind_direction_10m,weather_code,precipitation_probability&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,snowfall_sum');
    const now = Date.now();
    const hourly = parseForecastHourly(d?.hourly, now);
    if (!hourly.length) throw new Error('forecast has no future hours');

    const days = new Map<string, any>();
    const today = localDate(now);
    const dt = d?.daily?.time ?? [];
    for (let i = 0; i < dt.length; i++) {
      const date = localDate(dt[i] * 1000 + 6 * 3600e3);
      if (date >= today) continue;
      const sn = nonNeg(d.daily.snowfall_sum?.[i], 500);
      days.set(date, clean({
        date,
        minC: r(num(d.daily.temperature_2m_min?.[i]), 1),
        maxC: r(num(d.daily.temperature_2m_max?.[i]), 1),
        precipMm: r(nonNeg(d.daily.precipitation_sum?.[i], 1000), 1),
        snowMm: sn === undefined ? undefined : r(sn * 10, 1),
        source: 'Open-Meteo',
      }));
    }

    // The observed US NWS climate record replaces the model only where RCC-ACIS covers the airport.
    let climate: string | undefined;
    if (isUsClimateAirport(ICAO, Boolean(CITY.areas))) {
      try {
        const params = JSON.stringify({ sid: ICAO, sdate: localDate(now - 10 * 864e5), edate: localDate(now - 864e5), elems: ['maxt', 'mint', 'pcpn', 'snow', 'snwd'] });
        const a = await ctx.json('https://data.rcc-acis.org/StnData?params=' + encodeURIComponent(params));
        const f = (v: string, k: (x: number) => number) => (v === 'T' ? 0 : /^-?[\d.]+$/.test(v) ? r(k(+v)) : undefined);
        for (const [date, maxt, mint, pcpn, snow, snwd] of a.data ?? []) {
          const row = clean({ minC: f(mint, (x) => (x - 32) / 1.8), maxC: f(maxt, (x) => (x - 32) / 1.8), precipMm: f(pcpn, (x) => x * 25.4), snowMm: f(snow, (x) => x * 25.4), snowDepthMm: f(snwd, (x) => x * 25.4), trace: snow === 'T' || snwd === 'T' || undefined });
          if (row.maxC !== undefined) { days.set(date, { ...days.get(date), date, ...row, source: `NWS climate record, ${AIRPORT_NAME}` }); climate = `RCC-ACIS ${ICAO}`; }
        }
      } catch (e: any) { ctx.log('climate record unavailable: ' + e.message); }
    }

    const historyDays = [...days.values()].sort((a, b) => (a.date < b.date ? -1 : 1)).slice(-10);
    const sig = forecastSignature(hourly, historyDays, climate);
    if (sig === lastForecastSig && ctx.getEnv('forecast')) return;
    lastForecastSig = sig;
    ctx.env('forecast', { hourly, historyDays, sources: ['Open-Meteo', climate].filter(Boolean) }, now, 'estimated');
  },
});

/** The city's daily normals and records give "today is N° above normal" its baseline. */
const normals = defineAdapter({
  id: 'climate-normals',
  intervalMs: 12 * 3600e3,
  async poll(ctx) {
    if (!CLIMATE) return;
    let SINCE = ctx.cacheGet<string>('since');
    if (!SINCE) { const m = await ctx.json('https://data.rcc-acis.org/StnMeta?params=' + encodeURIComponent(JSON.stringify({ sids: CLIMATE, meta: ['valid_daterange'], elems: 'maxt' }))); SINCE = String(m.meta?.[0]?.valid_daterange?.[0]?.[0] ?? '1900').slice(0, 4); ctx.cacheSet('since', SINCE, 30 * 864e5); }
    const day = localDate(), md = day.slice(5);
    const q = (elems: unknown, extra: object) => ctx.json('https://data.rcc-acis.org/StnData?params=' + encodeURIComponent(JSON.stringify({ sid: CLIMATE, elems, ...extra })), { timeoutMs: 40000 });
    const n = await q([{ name: 'maxt', normal: '1' }, { name: 'mint', normal: '1' }, { name: 'pcpn', normal: '1' }, { name: 'snow', normal: '1' }], { sdate: day, edate: day });
    const smry = { reduce: 'max', add: 'date' }, low = { reduce: 'min', add: 'date' };
    const rec = await q([
      { name: 'maxt', interval: [1, 0, 0], duration: 1, smry, smry_only: 1 }, { name: 'mint', interval: [1, 0, 0], duration: 1, smry: low, smry_only: 1 },
      { name: 'snow', interval: [1, 0, 0], duration: 1, smry, smry_only: 1 },
    ], { sdate: SINCE + '-' + md, edate: `${+day.slice(0, 4) - 1}-${md}` });
    const c = (f: any) => (/^-?[\d.]+$/.test(String(f)) ? r((+f - 32) / 1.8) : undefined), y = (d: any) => (d ? +String(d).slice(0, 4) : undefined);
    const [, nx, nn, np, ns] = n.data[0], [hi, lo, sn] = rec.smry ?? [];
    ctx.env('normals', clean({
      date: day, station: `${CITY.name} (NWS climate record since ${SINCE})`, highC: c(nx), lowC: c(nn),
      precipMm: np === 'M' ? undefined : r(+np * 25.4), snowMm: ns === 'M' ? undefined : r(+ns * 25.4),
      recordHighC: c(hi?.[0]), recordHighYear: y(hi?.[1]), recordLowC: c(lo?.[0]), recordLowYear: y(lo?.[1]),
      recordSnowMm: sn?.[0] > 0 ? r(+sn[0] * 25.4) : undefined, recordSnowYear: sn?.[0] > 0 ? y(sn[1]) : undefined,
    }), localTime(day + ' 00:00')!, 'historical');
  },
});

export const airAdapter = defineAdapter({
  id: 'air-quality',
  intervalMs: 20 * 60e3,
  async poll(ctx) {
    const d = await ctx.json(OM_AIR);
    let stations: { name: string; pollutant: string; aqi: number; category: string; t: number }[] = [];
    // AirNow's public hourly file is US-only: skip the national S3 download entirely for cities without an AirNow reporting area.
    if (AIRNOW) {
      let rows = ctx.cacheGet<typeof stations>('airnow');
      if (!rows) {
        try {
          rows = [];
          const txt = await ctx.text('https://s3-us-west-1.amazonaws.com/files.airnowtech.org/airnow/today/reportingarea.dat', { timeoutMs: 40000 });
          for (const l of txt.split('\n')) {
            const f = l.split('|');
            if (f[8] !== AIRNOW[1] || f[7] !== AIRNOW[0] || f[5] !== 'O') continue;
            const m = /(\d+)\/(\d+)\/(\d+)/.exec(f[1]), u = m && localTime(`20${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')} ${f[2]}`);
            if (u && +f[12] >= 0) rows.push({ name: AIRNOW[0], pollutant: f[11], aqi: +f[12], category: f[13], t: u });
          }
          ctx.cacheSet('airnow', rows, 55 * 60e3);
        } catch (e: any) { ctx.log('AirNow file unavailable: ' + e.message); rows = []; }
      }
      const now = Date.now();
      stations = rows.filter((x) => now - x.t < 4 * 3600e3);
    }

    const { airPayload, uvPayload, t, uvT, basis, sig } = parseOpenMeteoAir(d, stations, AIRNOW);
    if (sig === lastAirSig && ctx.getEnv('air')?.t === t && ctx.getEnv('uv')?.t === uvT) return;
    lastAirSig = sig;
    ctx.env('air', airPayload, t, basis);
    ctx.env('uv', uvPayload, uvT, 'estimated');
  },
});

export default [forecastAdapter, normals, airAdapter];
