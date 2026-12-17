import { defineAdapter, ts, localDate } from '../../core/adapter.ts';
import { CENTER, type CityEvent } from '../../../../shared/model.ts';
import { CITY } from '../../../../shared/city.ts';
import { clock, day, sunEl } from './sky.ts';

// What the sky means from this city: aurora and space weather, and rocket launches it could see.
// Satellites, the Moon and planets, and asteroids are in sky.ts.

/** The ovation grid is 1 degree, longitudes 0..359 east. The city's column, a few degrees either side. */
const OLON = Math.round(((CENTER.lon % 360) + 360) % 360) % 360, OLAT = Math.round(CENTER.lat);
/** The city's own name, as the detail text says it. */
const HERE = CITY.name;

/** Single-pass NOAA Ovation aurora probability scan with proper 0°/360° prime-meridian longitude wraparound. */
export function scanOvationAurora(coordinates: readonly [number, number, number][], oLat = OLAT, oLon = OLON) {
  let overhead = 0, north = 0;
  for (let i = 0; i < coordinates.length; i++) {
    const c = coordinates[i];
    const lon = c[0], lat = c[1], p = c[2];
    const dLon = Math.abs(((lon - oLon + 540) % 360) - 180);
    if (dLon > 2) continue;
    if (lat === oLat) { if (p > overhead) overhead = p; }
    else if (lat > oLat && lat <= oLat + 6) { if (p > north) north = p; }
  }
  return { overhead, north };
}

/** Single-pass NOAA planetary K-index table scan without intermediate array allocations. */
export function scanKpForecast(rawRows: readonly any[], now: number) {
  let obsT = 0, obsKp: number | undefined;
  let peakT = 0, peakKp = -Infinity;
  const winStart = now - 3 * 36e5, winEnd = now + 36 * 36e5;
  for (let i = 0; i < rawRows.length; i++) {
    const r = rawRows[i];
    const tag = Array.isArray(r) ? r[0] : r?.time_tag;
    const kp = +(Array.isArray(r) ? r[1] : r?.kp);
    const kind = Array.isArray(r) ? r[2] : r?.observed;
    if (!Number.isFinite(kp) || typeof tag !== 'string') continue;
    const iso = tag.includes('T') ? tag : tag.replace(' ', 'T');
    const t = Date.parse(iso.endsWith('Z') ? iso : iso + 'Z');
    if (!Number.isFinite(t)) continue;
    if (kind !== 'predicted' && t <= now && t >= obsT) { obsT = t; obsKp = kp; }
    if (kind === 'predicted' && t > winStart && t < winEnd && kp > peakKp) { peakKp = kp; peakT = t; }
  }
  if (peakKp === -Infinity && obsKp !== undefined) { peakKp = obsKp; peakT = obsT; }
  return {
    obs: obsKp !== undefined ? { t: obsT, kp: obsKp } : undefined,
    peak: peakKp !== -Infinity ? { t: peakT, kp: peakKp } : undefined,
  };
}

const spaceWeather = defineAdapter({
  id: 'space-weather',
  intervalMs: 10 * 60e3,
  async poll(ctx) {
    const S = 'https://services.swpc.noaa.gov';
    const [k, o, f, w, b, sc] = await Promise.allSettled([ctx.json(`${S}/products/noaa-planetary-k-index-forecast.json`), ctx.json(`${S}/json/ovation_aurora_latest.json`), ctx.json(`${S}/json/goes/primary/xray-flares-latest.json`), ctx.json(`${S}/products/summary/solar-wind-speed.json`), ctx.json(`${S}/products/summary/solar-wind-mag-field.json`), ctx.json(`${S}/products/noaa-scales.json`)]);
    if (k.status === 'rejected') throw k.reason;
    const g = <X,>(r: PromiseSettledResult<X>) => (r.status === 'fulfilled' ? r.value : undefined), now = Date.now();
    const { obs, peak } = scanKpForecast(k.value as any[], now);
    let overhead: number | undefined, north: number | undefined; const ov = g(o) as any;
    if (Array.isArray(ov?.coordinates)) ({ overhead, north } = scanOvationAurora(ov.coordinates));
    const flare = (g(f) as any)?.[0], wind = (g(w) as any)?.[0] ?? g(w), mag = (g(b) as any)?.[0] ?? g(b), scales = (g(sc) as any)?.['0'];
    const swSpeed = wind?.proton_speed ?? (wind?.WindSpeed != null ? +wind.WindSpeed : undefined);
    const bz = mag?.bz_gsm ?? (mag?.Bz != null ? +mag.Bz : undefined);
    const auroraEnv: Record<string, unknown> = {};
    if (obs?.kp !== undefined) auroraEnv.kp = obs.kp;
    if (peak) { auroraEnv.kpPeakNext36h = peak.kp; auroraEnv.kpPeakAt = peak.t; }
    if (overhead !== undefined) auroraEnv.probabilityOverhead = overhead;
    if (north !== undefined) auroraEnv.probabilityNorthHorizon = north;
    if (typeof swSpeed === 'number' && Number.isFinite(swSpeed)) auroraEnv.solarWindKmS = swSpeed;
    if (typeof bz === 'number' && Number.isFinite(bz)) auroraEnv.bzNt = bz;
    if (flare?.current_class) auroraEnv.xrayClass = flare.current_class;
    if (flare?.max_class) auroraEnv.lastFlare = { class: flare.max_class, t: ts(flare.max_time) };
    if (scales?.R && scales?.S && scales?.G) auroraEnv.scales = { R: +scales.R.Scale, S: +scales.S.Scale, G: +scales.G.Scale };
    ctx.env('aurora', auroraEnv, obs?.t ?? now);

    const ev: CityEvent[] = [];
    if (peak && peak.kp >= 6) ev.push({ id: 'space-weather:aurora-' + localDate(peak.t), kind: 'astronomy', source: 'space-weather', title: `Aurora possible: Kp ${Math.round(peak.kp)} forecast ${day(peak.t)} near ${clock(peak.t)}`, detail: `NOAA forecasts a geomagnetic storm strong enough that aurora may reach the northern horizon from ${HERE}. Needs clear, dark sky.`, t: now, start: peak.t, end: peak.t + 3 * 36e5, severity: peak.kp >= 7.5 ? 2 : 1, basis: 'estimated', url: 'https://www.swpc.noaa.gov/products/aurora-30-minute-forecast', expires: peak.t + 6 * 36e5, props: { kp: peak.kp } });
    if ((north ?? 0) >= 30 && sunEl(now) < -8) ev.push({ id: 'space-weather:oval-' + localDate(now), kind: 'astronomy', source: 'space-weather', title: `The auroral oval is within sight of ${HERE}`, detail: `NOAA’s model puts the chance of aurora at ${north}% just north of ${HERE}.`, t: ts(ov?.['Observation Time']) ?? now, severity: 2, basis: 'estimated', expires: now + 3600e3, props: { north, overhead } });
    const ft = ts(flare?.max_time), big = /^(X|M[5-9])/.test(flare?.max_class ?? '');
    if (big && ft && now - ft < 24 * 36e5) ev.push({ id: 'space-weather:flare-' + ft, kind: 'astronomy', source: 'space-weather', title: `Solar flare, class ${flare.max_class}`, detail: 'Peak X-ray flux measured by NOAA GOES.', t: ft, start: ts(flare.begin_time), end: ts(flare.end_time), severity: flare.max_class[0] === 'X' ? 1 : 0, basis: 'observed', expires: ft + 24 * 36e5, props: { class: flare.max_class } });
    ctx.setEvents(ev);
  },
});

/** Wallops and Cape Canaveral climbs are visible only along the North American Atlantic seaboard (-82°..-50° W, 24°..50° N). */
export const isUsAtlanticCoast = (lat: number, lon: number) => lon > -82 && lon < -50 && lat > 24 && lat < 50;
const EAST = isUsAtlanticCoast(CENTER.lat, CENTER.lon);

/** Only launches an East Coast city could plausibly see: Wallops, and the Cape when it climbs the coast. */
const launches = defineAdapter({
  id: 'launch-library',
  intervalMs: 2 * 3600e3, // free tier: 15 requests an hour
  async poll(ctx) {
    if (!EAST) return ctx.setEvents([]);
    const d = await ctx.json('https://ll.thespacedevs.com/2.3.0/launches/upcoming/?limit=30&mode=normal', { timeoutMs: 40000 }), now = Date.now(), ev: CityEvent[] = [];
    for (const l of d.results ?? []) {
      const loc = String(l.pad?.location?.name ?? ''), net = ts(l.net), precise = /Second|Minute|Hour/.test(l.net_precision?.name ?? ''); if (!net || net < now - 2 * 36e5 || net > now + 14 * 864e5 || !precise) continue;
      const wallops = /Wallops/.test(loc), cape = /Cape Canaveral|Kennedy/.test(loc); if (!wallops && !cape) continue;
      const night = sunEl(net + 5 * 60e3), name = String(l.name).replace(/\s*\|\s*/, ': ');
      ev.push({
        id: 'launch-library:' + l.id, kind: 'launch', source: 'launch-library', title: `${name} from ${wallops ? 'Wallops Island' : 'Cape Canaveral'}, ${day(net)} ${clock(net)}`,
        detail: wallops ? `Wallops launches climb out over the Atlantic and can be seen low in the ${CENTER.lat > 37.9 ? 'south' : 'north'} from ${HERE} in a dark, clear sky.` : `Seen from ${HERE} only when the rocket flies up the coast${night < -4 && night > -20 ? '; the twilight timing would favour it' : ''}. Orbit: ${l.mission?.orbit?.name ?? 'not published'}.`,
        t: ts(l.last_updated) ?? now, start: ts(l.window_start) ?? net, end: Math.max(ts(l.window_end) ?? 0, net + 15 * 60e3), severity: wallops && night < 0 && net - now < 2 * 864e5 ? 1 : 0, basis: 'scheduled', url: 'https://thespacedevs.com/', expires: net + 3 * 36e5,
        props: { status: l.status?.abbrev, net, sunElevationHere: Math.round(night), orbit: l.mission?.orbit?.abbrev },
      });
    }
    ctx.setEvents(ev);
  },
});

export default [spaceWeather, launches];
