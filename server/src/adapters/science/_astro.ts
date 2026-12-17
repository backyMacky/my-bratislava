/** Sun, Moon and planets from Meeus, "Astronomical Algorithms" (truncated): Moon to about 0.01 to 0.02°, Sun 0.01°, planets a few arcminutes. */
import { gmst, jd } from './_orbit.ts';
const D = Math.PI / 180, mod = (x: number, m = 360) => ((x % m) + m) % m, sin = (d: number) => Math.sin(d * D), cos = (d: number) => Math.cos(d * D);
const DT = 69.2e3; // TT − UTC, ms, good for this decade
export const T = (ms: number) => (jd(ms + DT) - 2451545) / 36525;
export interface Pos { ra: number; dec: number; distKm: number }

export function obliquity(t: number) { return 23.4392911 - 0.0130042 * t + 0.00256 * cos(125.04 - 1934.136 * t); }
const nutLon = (t: number) => -0.00478 * sin(125.04 - 1934.136 * t);

function equInto(lon: number, lat: number, t: number, distKm: number, out?: Pos): Pos {
  const e = obliquity(t), ce = cos(e), se = sin(e), sl = sin(lon), cl = cos(lon);
  const ra = mod(Math.atan2(sl * ce - Math.tan(lat * D) * se, cl) / D);
  const dec = Math.asin(sin(lat) * ce + cos(lat) * se * sl) / D;
  if (out) { out.ra = ra; out.dec = dec; out.distKm = distKm; return out; }
  return { ra, dec, distKm };
}

/** Apparent ecliptic longitude (°) and distance (AU). */
export function sunEcl(ms: number) {
  const t = T(ms), L = 280.46646 + 36000.76983 * t + 0.0003032 * t * t, M = 357.52911 + 35999.05029 * t - 0.0001537 * t * t, e = 0.016708634 - 0.000042037 * t;
  const C = (1.914602 - 0.004817 * t) * sin(M) + (0.019993 - 0.000101 * t) * sin(2 * M) + 0.000289 * sin(3 * M);
  return { lon: mod(L + C - 0.00569 + nutLon(t)), r: (1.000001018 * (1 - e * e)) / (1 + e * cos(M + C)), geo: mod(L + C) };
}
export function sun(ms: number, out?: Pos): Pos {
  const t = T(ms), L = 280.46646 + 36000.76983 * t + 0.0003032 * t * t, M = 357.52911 + 35999.05029 * t - 0.0001537 * t * t, e = 0.016708634 - 0.000042037 * t;
  const C = (1.914602 - 0.004817 * t) * sin(M) + (0.019993 - 0.000101 * t) * sin(2 * M) + 0.000289 * sin(3 * M);
  const lon = mod(L + C - 0.00569 + nutLon(t)), r = (1.000001018 * (1 - e * e)) / (1 + e * cos(M + C));
  return equInto(lon, 0, t, r * 149597870.7, out);
}

// Flat contiguous Float64Array tables eliminate 67 nested array destructures per lunar evaluation:
// LR: [D, M, M', F, Σl (1e-6°), Σr (1e-3 km)] × 40
const LR_FLAT = new Float64Array([
  0, 0, 1, 0, 6288774, -20905355, 2, 0, -1, 0, 1274027, -3699111, 2, 0, 0, 0, 658314, -2955968, 0, 0, 2, 0, 213618, -569925,
  0, 1, 0, 0, -185116, 48888, 0, 0, 0, 2, -114332, -3149, 2, 0, -2, 0, 58793, 246158, 2, -1, -1, 0, 57066, -152138,
  2, 0, 1, 0, 53322, -170733, 2, -1, 0, 0, 45758, -204586, 0, 1, -1, 0, -40923, -129620, 1, 0, 0, 0, -34720, 108743,
  0, 1, 1, 0, -30383, 104755, 2, 0, 0, -2, 15327, 10321, 0, 0, 1, 2, -12528, 0, 0, 0, 1, -2, 10980, 79661,
  4, 0, -1, 0, 10675, -34782, 0, 0, 3, 0, 10034, -23210, 4, 0, -2, 0, 8548, -21636, 2, 1, -1, 0, -7888, 24208,
  2, 1, 0, 0, -6766, 30824, 1, 0, -1, 0, -5163, -8379, 1, 1, 0, 0, 4987, -16675, 2, -1, 1, 0, 4036, -12831,
  2, 0, 2, 0, 3994, -10445, 4, 0, 0, 0, 3861, -11650, 2, 0, -3, 0, 3665, 14403, 0, 1, -2, 0, -2689, -7003,
  2, 0, -1, 2, -2602, 0, 2, -1, -2, 0, 2390, 10056, 1, 0, 1, 0, -2348, 6322, 2, -2, 0, 0, 2236, -9884,
  0, 1, 2, 0, -2120, 5751, 0, 2, 0, 0, -2069, 0, 2, -2, -1, 0, 2048, -4950, 2, 0, 1, -2, -1773, 4130,
  2, 0, 0, 2, -1595, 0, 4, -1, -1, 0, 1215, -3958, 0, 0, 2, 2, -1110, 0, 3, 0, -1, 0, -892, 3258,
]);
// B: [D, M, M', F, Σb (1e-6°)] × 27
const B_FLAT = new Float64Array([
  0, 0, 0, 1, 5128122, 0, 0, 1, 1, 280602, 0, 0, 1, -1, 277693, 2, 0, 0, -1, 173237, 2, 0, -1, 1, 55413,
  2, 0, -1, -1, 46271, 2, 0, 0, 1, 32573, 0, 0, 2, 1, 17198, 2, 0, 1, -1, 9266, 0, 0, 2, -1, 8822,
  2, -1, 0, -1, 8216, 2, 0, -2, -1, 4324, 2, 0, 1, 1, 4200, 2, 1, 0, -1, -3359, 2, -1, -1, 1, 2463,
  2, -1, 0, 1, 2211, 2, -1, -1, -1, 2065, 0, 1, -1, -1, -1870, 4, 0, -1, -1, 1828, 0, 1, 0, 1, -1794,
  0, 0, 0, 3, -1749, 0, 1, -1, 1, -1565, 1, 0, 0, 1, -1491, 0, 1, 1, 1, -1475, 0, 1, 1, -1, -1410,
  0, 1, 0, -1, -1344, 1, 0, 0, -1, -1335,
]);

export function moonEcl(ms: number) {
  const t = T(ms);
  const Lp = 218.3164477 + 481267.88123421 * t - 0.0015786 * t * t;
  const d = 297.8501921 + 445267.1114034 * t - 0.0018819 * t * t;
  const m = 357.5291092 + 35999.0502909 * t;
  const mp = 134.9633964 + 477198.8675055 * t + 0.0087414 * t * t;
  const f = 93.272095 + 483202.0175233 * t - 0.0036539 * t * t;
  const E = 1 - 0.002516 * t, E2 = E * E;
  const a1 = 119.75 + 131.849 * t, a2 = 53.09 + 479264.29 * t, a3 = 313.45 + 481266.484 * t;
  let l = 3958 * sin(a1) + 1962 * sin(Lp - f) + 318 * sin(a2);
  let r = 0;
  let b = -2235 * sin(Lp) + 382 * sin(a3) + 175 * sin(a1 - f) + 175 * sin(a1 + f) + 127 * sin(Lp - mp) - 115 * sin(Lp + mp);
  for (let i = 0; i < LR_FLAT.length; i += 6) {
    const y = LR_FLAT[i + 1], ay = y < 0 ? -y : y;
    const k = ay === 0 ? 1 : ay === 1 ? E : E2;
    const a = (LR_FLAT[i] * d + y * m + LR_FLAT[i + 2] * mp + LR_FLAT[i + 3] * f) * D;
    l += LR_FLAT[i + 4] * k * Math.sin(a);
    r += LR_FLAT[i + 5] * k * Math.cos(a);
  }
  for (let i = 0; i < B_FLAT.length; i += 5) {
    const y = B_FLAT[i + 1], ay = y < 0 ? -y : y;
    const k = ay === 0 ? 1 : ay === 1 ? E : E2;
    b += B_FLAT[i + 4] * k * Math.sin((B_FLAT[i] * d + y * m + B_FLAT[i + 2] * mp + B_FLAT[i + 3] * f) * D);
  }
  return { lon: mod(Lp + l / 1e6 + nutLon(t)), lat: b / 1e6, distKm: 385000.56 + r / 1000 };
}
export function moon(ms: number, out?: Pos): Pos {
  const m = moonEcl(ms);
  return equInto(m.lon, m.lat, T(ms), m.distKm, out);
}
/** Moon minus Sun in ecliptic longitude, 0..360. 0 new, 90 first quarter, 180 full. */
export const elongation = (ms: number) => mod(moonEcl(ms).lon - sunEcl(ms).lon);

// JPL approximate elements, 1800–2050: a, e, i, L, peri, node and rates per century
const EL: Record<string, Float64Array> = {
  Mercury: new Float64Array([0.38709927, 0.20563593, 7.00497902, 252.2503235, 77.45779628, 48.33076593, 0.00000037, 0.00001906, -0.00594749, 149472.67411175, 0.16047689, -0.12534081]),
  Venus: new Float64Array([0.72333566, 0.00677672, 3.39467605, 181.9790995, 131.60246718, 76.67984255, 0.0000039, -0.00004107, -0.0007889, 58517.81538729, 0.00268329, -0.27769418]),
  Earth: new Float64Array([1.00000261, 0.01671123, -0.00001531, 100.46457166, 102.93768193, 0, 0.00000562, -0.00004392, -0.01294668, 35999.37244981, 0.32327364, 0]),
  Mars: new Float64Array([1.52371034, 0.0933941, 1.84969142, -4.55343205, -23.94362959, 49.55953891, 0.00001847, 0.00007882, -0.00813131, 19140.30268499, 0.44441088, -0.29257343]),
  Jupiter: new Float64Array([5.202887, 0.04838624, 1.30439695, 34.39644051, 14.72847983, 100.47390909, -0.00011607, -0.00013253, -0.00183714, 3034.74612775, 0.21252668, 0.20469106]),
  Saturn: new Float64Array([9.53667594, 0.05386179, 2.48599187, 49.95424423, 92.59887831, 113.66242448, -0.0012506, -0.00050991, 0.00193609, 1222.49362201, -0.41897216, -0.28867794]),
};
export const PLANETS = ['Mercury', 'Venus', 'Mars', 'Jupiter', 'Saturn'] as const;

/** Zero-allocation heliocentric ecliptic XYZ into `out` (length >= 3). */
function helioInto(n: string, t: number, out: Float64Array): void {
  const k = EL[n];
  const a = k[0] + k[6] * t, e = k[1] + k[7] * t, i = k[2] + k[8] * t;
  const L = k[3] + k[9] * t, w = k[4] + k[10] * t, O = k[5] + k[11] * t;
  const M = mod(L - w + 180) - 180;
  let E = M + (e / D) * sin(M);
  for (let j = 0; j < 8; j++) E += (M - (E - (e / D) * sin(E))) / (1 - e * cos(E));
  const x = a * (cos(E) - e), y = a * Math.sqrt(1 - e * e) * sin(E), p = w - O;
  const cp = cos(p), sp = sin(p), cO = cos(O), sO = sin(O), ci = cos(i), si = sin(i);
  out[0] = (cp * cO - sp * sO * ci) * x + (-sp * cO - cp * sO * ci) * y;
  out[1] = (cp * sO + sp * cO * ci) * x + (-sp * sO + cp * cO * ci) * y;
  out[2] = sp * si * x + cp * si * y;
}

const earthScratch = new Float64Array(3);
const planetScratch = new Float64Array(3);
let cachedEarthT = NaN;
const cachedEarthVec = new Float64Array(3);

function earthAt(t: number): Float64Array {
  if (t === cachedEarthT) return cachedEarthVec;
  helioInto('Earth', t, cachedEarthVec);
  cachedEarthT = t;
  return cachedEarthVec;
}

export type PlanetPos = Pos & { mag: number; elong: number };

/** Geocentric place of date (with precession and light time), distance and rough visual magnitude. Zero internal array allocations. */
export function planet(n: string, ms: number): PlanetPos {
  const t = T(ms);
  const e = earthAt(t);
  const ex = e[0], ey = e[1], ez = e[2];
  let tau = 0, vx = 0, vy = 0, vz = 0, dist = 1;
  for (let i = 0; i < 2; i++) {
    helioInto(n, t - tau / 36525, planetScratch);
    vx = planetScratch[0] - ex;
    vy = planetScratch[1] - ey;
    vz = planetScratch[2] - ez;
    dist = Math.hypot(vx, vy, vz);
    tau = dist * 0.0057755;
  }
  const lon = Math.atan2(vy, vx) / D + 1.396971 * t, lat = Math.asin(vz / dist) / D;
  const r = Math.hypot(planetScratch[0], planetScratch[1], planetScratch[2]), R = Math.hypot(ex, ey, ez);
  const ph = Math.acos(Math.max(-1, Math.min(1, (r * r + dist * dist - R * R) / (2 * r * dist)))) / D, k = 5 * Math.log10(r * dist);
  const mag = n === 'Mercury'
    ? -0.36 + k + 0.027 * ph + 2.2e-13 * ph ** 6
    : n === 'Venus'
      ? -4.34 + k + 0.013 * ph + 4.2e-7 * ph * ph * ph
      : n === 'Mars'
        ? -1.51 + k + 0.016 * ph
        : n === 'Jupiter'
          ? -9.25 + k + 0.014 * ph
          : -8.9 + k + 0.044 * ph;
  const elong = Math.acos(Math.max(-1, Math.min(1, (R * R + dist * dist - r * r) / (2 * R * dist)))) / D;
  const eq = equInto(mod(lon), lat, t, dist * 149597870.7);
  return { ra: eq.ra, dec: eq.dec, distKm: eq.distKm, mag, elong };
}

/** Fast zero-allocation planet equatorial Pos (skips magnitude/elongation math when solving rise/set). */
function planetPosInto(n: string, ms: number, out: Pos): Pos {
  const t = T(ms);
  helioInto('Earth', t, earthScratch);
  const ex = earthScratch[0], ey = earthScratch[1], ez = earthScratch[2];
  let tau = 0, vx = 0, vy = 0, vz = 0, dist = 1;
  for (let i = 0; i < 2; i++) {
    helioInto(n, t - tau / 36525, planetScratch);
    vx = planetScratch[0] - ex;
    vy = planetScratch[1] - ey;
    vz = planetScratch[2] - ez;
    dist = Math.hypot(vx, vy, vz);
    tau = dist * 0.0057755;
  }
  const lon = Math.atan2(vy, vx) / D + 1.396971 * t, lat = Math.asin(vz / dist) / D;
  return equInto(mod(lon), lat, t, dist * 149597870.7, out);
}

interface AstroSite {
  lat: number;
  sf: number;
  cf: number;
  rs: number;
  rc: number;
}
let lastSite: AstroSite | undefined;
function getSite(lat: number): AstroSite {
  if (lastSite && lastSite.lat === lat) return lastSite;
  const u = Math.atan(0.99664719 * Math.tan(lat * D));
  lastSite = { lat, sf: sin(lat), cf: cos(lat), rs: 0.99664719 * Math.sin(u), rc: Math.cos(u) };
  return lastSite;
}

export function topo(p: Pos, ms: number, lat: number, lon: number, out?: Pos): Pos {
  const site = getSite(lat), th = gmst(ms) / D + lon;
  const cDec = cos(p.dec);
  const x = p.distKm * cDec * cos(p.ra) - 6378.14 * site.rc * cos(th);
  const y = p.distKm * cDec * sin(p.ra) - 6378.14 * site.rc * sin(th);
  const z = p.distKm * sin(p.dec) - 6378.14 * site.rs;
  const d = Math.hypot(x, y, z);
  const ra = mod(Math.atan2(y, x) / D), dec = Math.asin(z / d) / D;
  if (out) { out.ra = ra; out.dec = dec; out.distKm = d; return out; }
  return { ra, dec, distKm: d };
}

const topoScratch: Pos = { ra: 0, dec: 0, distKm: 0 };
const bodyScratch: Pos = { ra: 0, dec: 0, distKm: 0 };

/** Topocentric azimuth/elevation (°, no refraction). */
export function altaz(p: Pos, ms: number, lat: number, lon: number) {
  const site = getSite(lat);
  const tp = topo(p, ms, lat, lon, topoScratch);
  const H = gmst(ms) / D + lon - tp.ra;
  const sDec = sin(tp.dec), cDec = cos(tp.dec), cH = cos(H), sH = sin(H);
  return {
    el: Math.asin(site.sf * sDec + site.cf * cDec * cH) / D,
    az: mod(Math.atan2(sH, cH * site.sf - (sDec / cDec) * site.cf) / D + 180),
  };
}

/** Zero-allocation topocentric elevation (°) for fast rise/set root-finding. */
export function topocentricEl(p: Pos, ms: number, lat: number, lon: number): number {
  const site = getSite(lat);
  const tp = topo(p, ms, lat, lon, topoScratch);
  const H = gmst(ms) / D + lon - tp.ra;
  return Math.asin(site.sf * sin(tp.dec) + site.cf * cos(tp.dec) * cos(H)) / D;
}

export function planetEl(n: string, ms: number, lat: number, lon: number): number {
  return topocentricEl(planetPosInto(n, ms, bodyScratch), ms, lat, lon);
}

export function moonEl(ms: number, lat: number, lon: number): number {
  return topocentricEl(moon(ms, bodyScratch), ms, lat, lon);
}

export const separation = (a: Pos, b: Pos) => {
  const sd = Math.sin(((b.dec - a.dec) * D) / 2), sr = Math.sin(((b.ra - a.ra) * D) / 2);
  const h = sd * sd + cos(a.dec) * cos(b.dec) * sr * sr;
  return (2 * Math.asin(Math.sqrt(h))) / D;
};

/** Bisect a continuous angular function for target degrees. */
export function crossing(f: (t: number) => number, target: number, a: number, b: number): number {
  const g = (t: number) => mod(f(t) - target + 180) - 180; let x = a, y = b; const s = g(x);
  for (let i = 0; i < 50 && y - x > 500; i++) { const m = (x + y) / 2; if (g(m) * s > 0) x = m; else y = m; }
  return Math.round((x + y) / 2);
}
