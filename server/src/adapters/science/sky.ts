import { defineAdapter, HttpError, localDate, localOffsetMs } from '../../core/adapter.ts';
import { CENTER, type CityEvent, type Entity } from '../../../../shared/model.ts';
import { CITY } from '../../../../shared/city.ts';
import { fromOmm, look, sgp4, subpoint, sunlit, sunVec, type Elements, type Look, type Propagator, type Vec } from './_orbit.ts';
import { altaz, crossing, elongation, moon, moonEcl, moonEl, planet, planetEl, PLANETS, separation, sun, sunEcl, topo, T } from './_astro.ts';

export const { lat: LAT, lon: LON } = CENTER, SKY = `${CITY.name} sky`;
const R1 = (v: number) => Math.round(v * 10) / 10;
const COMPASS = ['north', 'north-northeast', 'northeast', 'east-northeast', 'east', 'east-southeast', 'southeast', 'south-southeast', 'south', 'south-southwest', 'southwest', 'west-southwest', 'west', 'west-northwest', 'northwest', 'north-northwest'];
export const dir = (az: number) => COMPASS[Math.round((az % 360) / 22.5) % 16];

// Pre-allocated Intl formatters avoid costly ICU formatter construction on every event/pass label.
const CLOCK_FMT = new Intl.DateTimeFormat('en-US', { timeZone: CITY.tz, hour: 'numeric', minute: '2-digit' });
const DAY_FMT = new Intl.DateTimeFormat('en-US', { timeZone: CITY.tz, weekday: 'short', month: 'short', day: 'numeric' });
export const clock = (t: number) => CLOCK_FMT.format(t);
export const day = (t: number) => DAY_FMT.format(t);

const sunElVec: Vec = { x: 0, y: 0, z: 0 };
const sunElLook: Look = { az: 0, el: 0, range: 0 };
export const sunEl = (t: number) => look(sunVec(t, sunElVec), t, LAT, LON, 0.01, sunElLook).el;

const FAMOUS: Record<number, string> = { 25544: 'International Space Station', 48274: 'Tiangong space station', 20580: 'Hubble Space Telescope' };
const DOCKED_MODULES = /POISK|NAUKA|WENTIAN|MENGTIAN|PROGRESS|SOYUZ-MS|DRAGON|SHENZHOU|TIANZHOU|CYGNUS|HTV/;
const nice = (s: string) => s.replace(/ R\/B.*$/, ' rocket body').replace(/ DEB$/, ' debris');

export interface CompiledSat {
  el: Elements;
  at: Propagator;
  label: string;
  featured?: true;
}

export const MAX_SAT_CACHE = 1024;
const satPropCache = new Map<string, CompiledSat>();
let satCacheHits = 0;
let satCacheMisses = 0;

/**
 * Compile CelesTrak OMM JSON records into reusable SGP4 propagators, memoized by `NORAD_CAT_ID:EPOCH`
 * so unchanged orbital element sets are never re-parsed or re-initialized across poll ticks.
 */
export function compileSatellites(raw: readonly any[], now = Date.now()): CompiledSat[] {
  const seen = new Set<number>();
  const list: CompiledSat[] = [];
  for (let i = 0; i < raw.length; i++) {
    const o = raw[i];
    const id = +(o?.NORAD_CAT_ID ?? 0);
    if (!id || seen.has(id)) continue;
    const name = String(o.OBJECT_NAME ?? '');
    if (DOCKED_MODULES.test(name)) continue;
    const key = `${id}:${o.EPOCH ?? ''}`;
    let compiled = satPropCache.get(key);
    if (compiled) {
      satCacheHits++;
      satPropCache.delete(key);
      satPropCache.set(key, compiled);
    } else {
      let el: Elements;
      try { el = fromOmm(o); } catch { continue; }
      if (2 * Math.PI / el.n >= 225) continue;
      compiled = {
        el,
        at: sgp4(el),
        label: FAMOUS[el.id] ?? nice(el.name),
        featured: FAMOUS[el.id] ? true : undefined,
      };
      satCacheMisses++;
      satPropCache.set(key, compiled);
      while (satPropCache.size > MAX_SAT_CACHE) satPropCache.delete(satPropCache.keys().next().value!);
    }
    if (now - compiled.el.epoch > 5 * 864e5) continue; // stale elements are not worth drawing
    seen.add(id);
    list.push(compiled);
  }
  return list;
}

export function satCacheStats() {
  return { size: satPropCache.size, hits: satCacheHits, misses: satCacheMisses };
}
export function resetSatCacheForTest(): void {
  satPropCache.clear();
  satCacheHits = 0;
  satCacheMisses = 0;
}

/** CelesTrak: fetched at most every 6 h (their limit is one download per 2 h per group); positions are propagated locally. */
let sats: CompiledSat[] = [], satsAt = 0, passes: CityEvent[] = [], passesAt = 0, gpNext = 0, gpFails = 0;
const posScratch: Vec = { x: 0, y: 0, z: 0 };
const posLaterScratch: Vec = { x: 0, y: 0, z: 0 };
const lookScratch: Look = { az: 0, el: 0, range: 0 };
const lookLaterScratch: Look = { az: 0, el: 0, range: 0 };

const celestrak = defineAdapter({
  id: 'celestrak',
  intervalMs: 30e3,
  staleAfterMs: 5 * 60e3,
  async poll(ctx) {
    const now = Date.now();
    if (!sats.length || now - satsAt > 6 * 3600e3) {
      let raw = ctx.cacheGet<any[]>('gp');
      let refresh = true;
      if (!raw && now < gpNext) {
        ctx.log('celestrak cooling down after a failed fetch');
        if (!sats.length) { ctx.setEntities([]); return; }
        refresh = false;
      } else if (!raw) {
        try {
          raw = [];
          for (const g of ['stations', 'visual']) raw.push(...await ctx.json(`https://celestrak.org/NORAD/elements/gp.php?GROUP=${g}&FORMAT=json`, { timeoutMs: 40000 }));
          ctx.cacheSet('gp', raw, 6 * 3600e3);
          gpFails = 0;
        } catch (e) {
          gpFails = Math.min(gpFails + 1, 6);
          const ra = e instanceof HttpError && e.retryAfterMs ? e.retryAfterMs : 0;
          gpNext = now + Math.max(ra, 60e3 * 2 ** gpFails);
          ctx.log(`celestrak unavailable (${e instanceof Error ? e.message : e}); the city keeps running`);
          if (!sats.length) { ctx.setEntities([]); return; }
          refresh = false;
        }
      }
      if (refresh && raw) {
        const list = compileSatellites(raw, now);
        if (!list.length) {
          ctx.log('celestrak returned no fresh elements');
          if (!sats.length) { ctx.setEntities([]); return; }
        } else { sats = list; satsAt = now; passesAt = 0; }
      }
    }
    const dark = sunEl(now) < -6, out: Entity[] = []; let litUp = 0;
    for (let i = 0; i < sats.length; i++) {
      const { el, at, label, featured } = sats[i];
      const p = at(now, posScratch);
      const l = look(p, now, LAT, LON, 0.01, lookScratch);
      if (!(l.el > 5)) continue;
      const s = subpoint(p, now), lit = sunlit(p, now);
      const later = look(at(now + 5000, posLaterScratch), now + 5000, LAT, LON, 0.01, lookLaterScratch);
      if (lit && l.el > 10) litUp++;
      out.push({
        id: 'celestrak:' + el.id, kind: 'satellite', source: 'celestrak', basis: 'estimated', label, lat: s.lat, lon: s.lon, alt: Math.round(s.alt * 1000), t: now, expires: now + 120e3,
        props: { az: R1(l.az), el: R1(l.el), rangeKm: Math.round(l.range), azRate: Math.round((((later.az - l.az + 540) % 360) - 180) * 200) / 1000, elRate: Math.round((later.el - l.el) * 200) / 1000, sunlit: lit, visible: lit && dark && l.el > 10, norad: el.id, elementsAgeH: Math.round((now - el.epoch) / 36e5), featured },
      });
    }
    ctx.setEntities(out);
    ctx.env('satellites', { aboveHorizon: out.length, sunlit: litUp, visibleNow: dark ? litUp : 0, tracked: sats.length }, now, 'estimated');
    if (now - passesAt > 30 * 60e3) { passes = findPasses(now, sats); passesAt = now; }
    ctx.setEvents(passes.filter((e) => e.end! > now - 60e3));
  },
});

const passVec: Vec = { x: 0, y: 0, z: 0 };
const passLook: Look = { az: 0, el: 0, range: 0 };

export function findPasses(now: number, satList: readonly CompiledSat[] = sats): CityEvent[] {
  const ev: CityEvent[] = [], H = 10;
  for (const id of Object.keys(FAMOUS).map(Number)) {
    const s = satList.find((x) => x.el.id === id); if (!s) continue;
    const evalLook = (t: number) => look(s.at(t, passVec), t, LAT, LON, 0.01, passLook);
    for (let t = now - 10 * 60e3; t < now + 48 * 3600e3;) {
      if (evalLook(t).el < H) { t += 30e3; continue; }
      const edge = (a: number, b: number) => {
        const up = evalLook(b).el > H;
        for (let i = 0; i < 14; i++) {
          const m = (a + b) / 2;
          if ((evalLook(m).el > H) === up) b = m; else a = m;
        }
        return Math.round(b / 1000) * 1000;
      };
      const rise = edge(t - 30e3, t);
      let end = t;
      while (evalLook(end).el >= H) end += 15e3;
      const set = edge(end - 15e3, end);
      let maxEl = 0, maxAz = 0, maxT = rise, maxRange = 0, seenFrom = 0, seenTo = 0, bestEl = 0;
      for (let x = rise; x <= set; x += 2000) {
        const q = evalLook(x);
        if (q.el > maxEl) { maxEl = q.el; maxAz = q.az; maxRange = q.range; maxT = x; }
        if (sunEl(x) < -6 && sunlit(passVec, x)) {
          seenFrom ||= x; seenTo = x;
          if (q.el > bestEl) bestEl = q.el;
        }
      }
      t = end + 60e3;
      const visible = seenTo - seenFrom >= 30e3;
      if (set < now || (!visible && (id !== 25544 || maxEl < 45))) continue; // an unseen pass is only worth a mention when it is nearly overhead
      const riseAz = evalLook(rise).az, setAz = evalLook(set).az, track = [];
      for (let i = 0; i <= 8; i++) {
        const x = rise + ((set - rise) * i) / 8, q = evalLook(x);
        track.push([x, R1(q.az), R1(q.el)]);
      }
      ev.push({
        id: `celestrak:pass-${id}-${Math.round(maxT / 600e3)}`, kind: 'satellite-pass', source: 'celestrak', basis: 'estimated', severity: visible && bestEl >= 40 ? 1 : 0, t: s.el.epoch, start: rise, end: set, expires: set + 10 * 60e3,
        title: visible ? `${FAMOUS[id]} visible ${clock(seenFrom)}, up to ${Math.round(bestEl)}° high` : `${FAMOUS[id]} passes overhead unseen, ${clock(maxT)}`,
        detail: visible ? `Rises in the ${dir(riseAz)} at ${clock(rise)}, highest (${Math.round(maxEl)}°) in the ${dir(maxAz)} at ${clock(maxT)}, sets in the ${dir(setAz)} at ${clock(set)}.${seenFrom > rise + 10e3 ? ' Emerges from Earth’s shadow on the way.' : ''}${seenTo < set - 10e3 ? ' Fades into Earth’s shadow before setting.' : ''}` : `Peak ${Math.round(maxEl)}° in the ${dir(maxAz)}. ${sunEl(maxT) > -6 ? 'The sky is too bright to see it.' : 'It is in Earth’s shadow.'}`,
        place: SKY, url: id === 25544 ? 'https://spotthestation.nasa.gov/' : undefined,
        props: { norad: id, visible, rise: { t: rise, az: R1(riseAz), el: H }, max: { t: maxT, az: R1(maxAz), el: R1(maxEl), rangeKm: Math.round(maxRange) }, set: { t: set, az: R1(setAz), el: H }, ...(visible ? { seen: { from: seenFrom, to: seenTo, bestEl: R1(bestEl) } } : {}), track },
      });
    }
  }
  return ev.sort((a, b) => a.start! - b.start!);
}

// IMO working list of annual showers: solar longitude of maximum (J2000), zenithal hourly rate
const SHOWERS: [string, number, number][] = [['Quadrantids', 283.15, 80], ['Lyrids', 32.32, 18], ['Eta Aquariids', 45.5, 50], ['Southern delta Aquariids', 127.6, 25], ['Perseids', 140.0, 100], ['Orionids', 208, 20], ['Leonids', 235.27, 15], ['Geminids', 262.2, 150], ['Ursids', 270.7, 10]];
const PHASE = ['New moon', 'First quarter moon', 'Full moon', 'Last quarter moon'];
const phaseName = (e: number) => (e < 7 || e > 353 ? 'New moon' : e < 83 ? 'Waxing crescent' : e < 97 ? 'First quarter' : e < 173 ? 'Waxing gibbous' : e < 187 ? 'Full moon' : e < 263 ? 'Waning gibbous' : e < 277 ? 'Last quarter' : 'Waning crescent');

const COARSE_STEP = 15 * 60e3;
const FINE_STEP = 5 * 60e3;

/**
 * Next rise and set within 26 h; h0 is the standard altitude.
 * Uses a 15-minute coarse scan with 5-minute bracket refinement on sign changes or near-horizon grazing (< 1.5°),
 * producing identical 1-minute rounded timestamps in ~1/3 the ephemeris evaluations.
 */
export function riseSet(f: (t: number) => number, now: number, h0: number) {
  let rise: number | undefined, set: number | undefined;
  const endLimit = now + 26 * 3600e3;
  let prevT = now;
  let prev = f(now) - h0;

  const refine5m = (tStart: number, vStart: number, tEnd: number, vEnd: number) => {
    let p = vStart;
    for (let s = tStart + FINE_STEP; s <= tEnd && !(rise && set); s += FINE_STEP) {
      const c = s === tEnd ? vEnd : f(s) - h0;
      if ((p < 0) !== (c < 0)) {
        const x = Math.round((s - FINE_STEP + (FINE_STEP * p) / (p - c)) / 60e3) * 60e3;
        if (c > 0) rise ??= x; else set ??= x;
      }
      p = c;
    }
  };

  for (let t = now + COARSE_STEP; t < endLimit + COARSE_STEP && !(rise && set); t += COARSE_STEP) {
    const clampedT = t >= endLimit ? endLimit - FINE_STEP : t;
    if (clampedT <= prevT) break;
    const cur = f(clampedT) - h0;
    if ((prev < 0) !== (cur < 0) || Math.abs(prev) < 1.5 || Math.abs(cur) < 1.5) {
      refine5m(prevT, prev, clampedT, cur);
    }
    prevT = clampedT;
    prev = cur;
    if (clampedT >= endLimit - FINE_STEP) break;
  }
  return { rise, set };
}

let almanac: CityEvent[] = [], almanacAt = 0;

export function computeSkyState(now = Date.now()) {
  const m = moon(now), sPos = sun(now), el = elongation(now);
  const am = altaz(m, now, LAT, LON), as = altaz(sPos, now, LAT, LON);
  const illum = (1 - Math.cos((separation(sPos, m) * Math.PI) / 180)) / 2;
  const planets = PLANETS.map((n) => {
    const p = planet(n, now), a = altaz(p, now, LAT, LON);
    return {
      name: n, az: R1(a.az), el: R1(a.el), mag: R1(p.mag), elongation: Math.round(p.elong),
      up: a.el > 0, visible: a.el > 8 && as.el < -6 && p.elong > 12,
      ...riseSet((t) => planetEl(n, t, LAT, LON), now, -0.57),
    };
  });
  return {
    moon: {
      phase: phaseName(el), elongation: R1(el), illumination: Math.round(illum * 100) / 100,
      az: R1(am.az), el: R1(am.el), distKm: Math.round(m.distKm),
      ...riseSet((t) => moonEl(t, LAT, LON), now, 0.125),
    },
    sun: { az: R1(as.az), el: R1(as.el) },
    planets,
    accuracy: 'Moon 0.02°, planets a few arcminutes',
  };
}

const astronomy = defineAdapter({
  id: 'astronomy',
  intervalMs: 2 * 60e3,
  async poll(ctx) {
    const now = Date.now();
    ctx.env('sky', computeSkyState(now), now, 'estimated');
    if (now - almanacAt > 3600e3) { almanac = build(now); almanacAt = now; }
    ctx.setEvents(almanac);
  },
});

function build(now: number): CityEvent[] {
  const ev: CityEvent[] = [], midnight = now - (now % 864e5);
  const push = (key: string, t: number, title: string, detail: string, severity: 0 | 1 | 2, end = t + 3600e3, props: Record<string, unknown> = {}) => ev.push({ id: `astronomy:${key}`, kind: 'astronomy', source: 'astronomy', title, detail, place: SKY, t: midnight, start: t, end, severity, basis: 'scheduled', expires: end + 6 * 3600e3, props });
  for (let t = midnight - 864e5; t < midnight + 400 * 864e5; t += 864e5) for (let q = 0; q < 4; q++) {
    const g = (x: number) => ((elongation(x) - q * 90 + 540) % 360) - 180; const a = g(t); if (!(a <= 0 && a > -30 && g(t + 864e5) > 0)) continue;
    const x = Math.round(crossing(elongation, q * 90, t, t + 864e5) / 60e3) * 60e3, dist = moonEcl(x).distKm;
    if (x > now - 12 * 3600e3 && x < now + 12 * 864e5) push(`moon-${q}-${localDate(x)}`, x, `${PHASE[q]}, ${day(x)} at ${clock(x)}`, `${Math.round(dist / 100) * 100} km away.${q === 2 && dist < 360000 ? ' A perigee full moon: larger than usual, with higher tides.' : ''}`, q === 2 && x - now < 2 * 864e5 ? 1 : 0, x + 3600e3, { illumination: [0, 0.5, 1, 0.5][q] });
    if (q === 0) { const e = solarEclipse(x); if (e && e.end > now) push(`solar-eclipse-${localDate(x)}`, e.start, `Partial solar eclipse seen from ${CITY.name}, ${day(e.max)}`, `${Math.round(e.mag * 100)}% of the Sun’s diameter is covered at ${clock(e.max)}. Begins ${clock(e.start)}, ends ${clock(e.end)} (or at sunset). Never look without eclipse glasses.`, e.max - now < 7 * 864e5 ? 2 : 0, e.end, { magnitude: Math.round(e.mag * 100) / 100 }); }
    if (q === 2) { const e = lunarEclipse(x); if (e && e.end > now) push(`lunar-eclipse-${localDate(x)}`, e.start, `${e.mag >= 1 ? 'Total' : 'Partial'} lunar eclipse seen from ${CITY.name}, ${day(e.max)}`, `Greatest at ${clock(e.max)}, umbral magnitude ${e.mag.toFixed(2)}. Partial phase ${clock(e.start)} to ${clock(e.end)}.`, e.max - now < 7 * 864e5 ? 2 : 0, e.end, { magnitude: Math.round(e.mag * 100) / 100 }); }
  }
  for (const [name, lon, zhr] of SHOWERS) for (let t = now - 2 * 864e5; t < now + 21 * 864e5; t += 864e5) {
    const L = (x: number) => (((sunEcl(x).geo - 1.396971 * T(x)) % 360) + 360) % 360, g = (x: number) => ((L(x) - lon + 540) % 360) - 180;
    if (!(g(t) <= 0 && g(t) > -5 && g(t + 864e5) > 0)) continue;
    const x = Math.round(crossing(L, lon, t, t + 864e5) / 1800e3) * 1800e3, night = x + localOffsetMs(x), evening = x - (((night % 864e5) + 864e5) % 864e5) + (((night % 864e5) / 36e5) < 12 ? -5 : 19) * 36e5;
    if (evening + 11 * 3600e3 < now) continue;
    const ill = (1 - Math.cos((elongation(evening + 5 * 36e5) * Math.PI) / 180)) / 2;
    push('meteors-' + name.replace(/\W/g, '') + '-' + localDate(x).slice(0, 4), evening, `${name} meteor shower peaks the night of ${day(evening)}`, `Up to ${zhr} meteors an hour under a perfect sky; far fewer from the city. Moon ${Math.round(ill * 100)}% lit that night.`, evening - now < 864e5 && zhr >= 50 ? 1 : 0, evening + 10 * 3600e3, { zhr, moonlight: Math.round(ill * 100) / 100 });
  }
  return ev;
}
function solarEclipse(x: number) {
  let best = { mag: 0, t: 0 }, start = 0, end = 0;
  for (let t = x - 4 * 36e5; t < x + 4 * 36e5; t += 60e3) {
    const s = sun(t); if (altaz(s, t, LAT, LON).el < 0) continue;
    const m = topo(moon(t), t, LAT, LON), rs = Math.asin(695700 / s.distKm), rm = Math.asin(1737.4 / m.distKm), mag = (rs + rm - (separation(s, m) * Math.PI) / 180) / (2 * rs); if (mag <= 0) continue;
    start ||= t; end = t; if (mag > best.mag) best = { mag, t };
  }
  return best.mag > 0.01 ? { mag: best.mag, max: best.t, start, end } : null;
}
function lunarEclipse(x: number) {
  let best = { mag: 0, t: 0 }, start = 0, end = 0, seen = false;
  for (let t = x - 3 * 36e5; t < x + 3 * 36e5; t += 60e3) {
    const s = sun(t), m = moon(t), k = 180 / Math.PI, par = Math.asin(6378.14 / m.distKm) * k, sp = Math.asin(6378.14 / s.distKm) * k, sr = Math.asin(695700 / s.distKm) * k, mr = Math.asin(1737.4 / m.distKm) * k;
    const umbra = 1.01 * par + sp - sr, d = separation({ ra: (s.ra + 180) % 360, dec: -s.dec, distKm: 1 }, m), mag = (umbra + mr - d) / (2 * mr); if (mag <= 0) continue;
    start ||= t; end = t; if (mag > best.mag) best = { mag, t }; if (altaz(m, t, LAT, LON).el > 0) seen = true;
  }
  return best.mag > 0.01 && seen ? { mag: best.mag, max: best.t, start, end } : null;
}

const neo = defineAdapter({
  id: 'jpl-close-approaches',
  intervalMs: 6 * 3600e3,
  async poll(ctx) {
    const d = await ctx.json('https://ssd-api.jpl.nasa.gov/cad.api?date-min=now&date-max=%2B14&dist-max=0.05&sort=date'), ix = (n: string) => d.fields.indexOf(n), LD = 0.00256955529, now = Date.now(), ev: CityEvent[] = [];
    for (const r of d.data ?? []) {
      const m = /^(\d{4})-(\w{3})-(\d\d) (\d\d):(\d\d)/.exec(r[ix('cd')]); if (!m) continue;
      const t = Date.UTC(+m[1], ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(m[2]), +m[3], +m[4], +m[5]) - 69e3, au = +r[ix('dist')], h = +r[ix('h')], lo = Math.round((1329e3 / Math.sqrt(0.25)) * 10 ** (-h / 5)), hi = Math.round((1329e3 / Math.sqrt(0.05)) * 10 ** (-h / 5));
      if ((au > LD * 1.5 && h > 22) || t < now - 3600e3) continue;
      ev.push({ id: 'jpl-close-approaches:' + r[ix('des')].replace(/\s/g, '-') + '-' + localDate(t), kind: 'astronomy', source: 'jpl-close-approaches', title: `Asteroid ${r[ix('des')]} passes ${R1(au / LD)} lunar distances away, ${day(t)}`, detail: `Roughly ${lo} to ${hi} m across (from its brightness), moving ${R1(+r[ix('v_rel')])} km/s. No danger.`, t: now - (now % 864e5), start: t, end: t + 3600e3, severity: au < LD * 0.5 ? 1 : 0, basis: 'estimated', url: 'https://cneos.jpl.nasa.gov/ca/', expires: t + 12 * 36e5, props: { lunarDistances: R1(au / LD), uncertainty: r[ix('t_sigma_f')] } });
    }
    ctx.setEvents(ev);
  },
});

// Space weather and rocket launches depend on where you stand, so a city writes its own; Boston has both.
export default [celestrak, astronomy, neo];
