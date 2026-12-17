import { defineAdapter, HttpError, ts } from '../../core/adapter.ts';
import { CENTER } from '../../../../shared/model.ts';
import { CITY } from '../../../../shared/city.ts';

/**
 * Current weather anywhere, from Open-Meteo's model for the city's centre. It is what makes the sky, cloud, rain and
 * snow in the scene follow the real ones on a city's first day. A model is not an observation, so readings are marked
 * estimated. A city with a weather service of its own writes a feed with this same name in its folder, and that one
 * is used instead (Boston does, with the National Weather Service station at Logan).
 */
const OM = `https://api.open-meteo.com/v1/forecast?latitude=${CENTER.lat}&longitude=${CENTER.lon}&wind_speed_unit=ms&timeformat=unixtime&timezone=${encodeURIComponent(CITY.tz)}`;
export type Wx = 'clear' | 'cloudy' | 'fog' | 'rain' | 'snow' | 'sleet' | 'thunder';

/** WMO weather code → the condition the scene draws. */
export function condition(code: number, cloud: number): Wx {
  if (code >= 95) return 'thunder';
  if (code === 56 || code === 57 || code === 66 || code === 67 || code === 68 || code === 69 || code === 79 || code === 83 || code === 84) return 'sleet';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  if ((code >= 51 && code <= 65) || (code >= 80 && code <= 82)) return 'rain';
  if (code === 45 || code === 48) return 'fog';
  return code >= 3 || cloud >= 0.6 ? 'cloudy' : 'clear';
}

const WORDS: Record<Wx, string> = { clear: 'Clear', cloudy: 'Cloudy', fog: 'Fog', rain: 'Rain', snow: 'Snow', sleet: 'Sleet', thunder: 'Thunderstorm' };
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const inRange = (v: unknown, lo: number, hi: number) => {
  const n = num(v);
  return n !== undefined && n >= lo && n <= hi ? n : undefined;
};
const clamp = (v: unknown, lo: number, hi: number) => {
  const n = num(v);
  return n === undefined ? undefined : n < lo ? lo : n > hi ? hi : n;
};
const round = (v: number | undefined, n = 1) => {
  if (v === undefined) return undefined;
  const f = 10 ** n;
  return Math.round(v * f) / f;
};
const pct01 = (v: unknown) => {
  const c = clamp(v, 0, 100);
  return c === undefined ? undefined : c / 100;
};

export function parseCurrentWeather(c: any): { t: number; reading: Record<string, unknown>; sig: string } {
  const t = ts(c?.time);
  if (!c || !t) throw new Error('no current weather');

  // amounts are per reporting interval; guard interval to [60s, 3h] so malformed 0/negative intervals never explode rates
  const intervalSec = typeof c.interval === 'number' && Number.isFinite(c.interval) && c.interval >= 60 && c.interval <= 10800 ? c.interval : 900;
  const per = 3600 / intervalSec;

  const cloud = pct01(c.cloud_cover) ?? 0;
  const code = inRange(c.weather_code, 0, 99) ?? 0;
  const wx = condition(code, cloud);

  const tempC = round(inRange(c.temperature_2m, -80, 65), 1);
  const feelsC = round(inRange(c.apparent_temperature, -95, 75), 1);
  const dewC = round(inRange(c.dew_point_2m, -90, 50), 1);
  const humidity = round(clamp(c.relative_humidity_2m, 0, 100), 0);
  const windMps = round(inRange(c.wind_speed_10m, 0, 120), 1);
  const rawDir = num(c.wind_direction_10m);
  const windDir = rawDir === undefined ? undefined : Math.round(((rawDir % 360) + 360) % 360) % 360;
  const rawGust = round(inRange(c.wind_gusts_10m, 0, 150), 1);
  const gustMps = rawGust === undefined ? undefined : windMps !== undefined && rawGust < windMps ? windMps : rawGust;
  const pressureHpa = round(inRange(c.pressure_msl, 870, 1085), 1);
  const visibilityM = round(inRange(c.visibility, 0, 100000), 0);
  const cloudR = round(cloud, 2);
  const cloudLow = round(pct01(c.cloud_cover_low), 2);
  const cloudMid = round(pct01(c.cloud_cover_mid), 2);
  const cloudHigh = round(pct01(c.cloud_cover_high), 2);

  const pRaw = inRange(c.precipitation, 0, 500);
  const rRaw = inRange(c.rain, 0, 500);
  const sRaw = inRange(c.snowfall, 0, 200); // Open-Meteo snowfall is in cm per interval
  const precipMmH = pRaw === undefined ? undefined : round(Math.min(500, pRaw * per), 2);
  const rainMmH = rRaw === undefined ? undefined : round(Math.min(500, rRaw * per), 2);
  const snowMmH = sRaw === undefined ? undefined : round(Math.min(500, sRaw * 10 * per), 2);
  const snowDepthM = round(inRange(c.snow_depth, 0, 30), 3);
  const isDay = c.is_day === 1;

  const reading: Record<string, unknown> = {};
  if (tempC !== undefined) reading.tempC = tempC;
  if (feelsC !== undefined) reading.feelsC = feelsC;
  if (dewC !== undefined) reading.dewC = dewC;
  if (humidity !== undefined) reading.humidity = humidity;
  if (windMps !== undefined) reading.windMps = windMps;
  if (windDir !== undefined) reading.windDir = windDir;
  if (gustMps !== undefined) reading.gustMps = gustMps;
  if (pressureHpa !== undefined) reading.pressureHpa = pressureHpa;
  if (visibilityM !== undefined) reading.visibilityM = visibilityM;
  if (cloudR !== undefined) reading.cloud = cloudR;
  if (cloudLow !== undefined) reading.cloudLow = cloudLow;
  if (cloudMid !== undefined) reading.cloudMid = cloudMid;
  if (cloudHigh !== undefined) reading.cloudHigh = cloudHigh;
  if (precipMmH !== undefined) reading.precipMmH = precipMmH;
  if (rainMmH !== undefined) reading.rainMmH = rainMmH;
  if (snowMmH !== undefined) reading.snowMmH = snowMmH;
  if (snowDepthM !== undefined) reading.snowDepthM = snowDepthM;
  reading.text = WORDS[wx];
  reading.isDay = isDay;
  reading.wx = wx;
  reading.sources = ['Open-Meteo current (model)'];

  const sig = `${t}|${tempC}|${feelsC}|${humidity}|${windMps}|${windDir}|${gustMps}|${pressureHpa}|${visibilityM}|${cloudR}|${precipMmH}|${rainMmH}|${snowMmH}|${snowDepthM}|${wx}|${isDay ? 1 : 0}`;
  return { t, reading, sig };
}

/** After a 429 or a failed fetch, do not ask again until this time. The city keeps the last sky. */
let wxNext = 0;
let lastWxSig = '';
let lastWxT = 0;

export function resetWeatherStateForTest(): void {
  wxNext = 0;
  lastWxSig = '';
  lastWxT = 0;
}

export default defineAdapter({
  id: 'weather-now',
  intervalMs: 10 * 60e3,
  staleAfterMs: 60 * 60e3,
  async poll(ctx) {
    if (Date.now() < wxNext) return;
    let d: any;
    try {
      d = await ctx.json<any>(OM + '&current=temperature_2m,apparent_temperature,dew_point_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m,wind_gusts_10m,pressure_msl,visibility,cloud_cover,cloud_cover_low,cloud_cover_mid,cloud_cover_high,precipitation,rain,snowfall,snow_depth,weather_code,is_day');
    } catch (e) {
      const ra = e instanceof HttpError && e.retryAfterMs ? e.retryAfterMs : 0;
      wxNext = Date.now() + Math.max(ra, 15 * 60e3);
      ctx.log(`Open-Meteo unavailable (${e instanceof Error ? e.message : e}); the sky keeps its last reading`);
      return;
    }
    const { t, reading, sig } = parseCurrentWeather(d?.current);
    // Short-circuit unchanged 15-minute model step to avoid redundant JSON deep-cloning & SSE delta checks
    if (t === lastWxT && sig === lastWxSig && ctx.getEnv('weather')?.t === t) return;
    lastWxT = t;
    lastWxSig = sig;
    ctx.env('weather', reading, t, 'estimated');
  },
});
