import { defineAdapter, ts, localTime, localDate, MPS_PER_KNOT, plain } from '../../core/adapter.ts';
import { BOUNDS, CENTER, inBounds, type Entity } from '../../../../shared/model.ts';
import { CITY } from '../../../../shared/city.ts';
import { readings } from './_readings.ts';

const B = BOUNDS;
const OMIT = new Set(CITY.text?.omitSources ?? []);
/** Radius in km from the centre to the farthest corner of the bounds. */
const REACH_KM = Math.ceil(Math.max(...[B.south, B.north].flatMap((la) => [B.west, B.east].map((lo) => Math.hypot((la - CENTER.lat) * 111.1, (lo - CENTER.lon) * 111.1 * Math.cos(CENTER.lat * Math.PI / 180))))));
const SC_PAD = 0.02, SC_SOUTH = B.south - SC_PAD, SC_NORTH = B.north + SC_PAD, SC_WEST = B.west - SC_PAD, SC_EAST = B.east + SC_PAD;

export const MAX_SENSOR_LOCATIONS = 1000;

interface SensorMetricSpec {
  slot: number;
  label: string;
  unit: string;
  scale: number;
  min: number;
  max: number;
}

/** Physical plausibility bounds reject stuck SDS011 laser saturation (1999.9 µg/m³) and failed BME280/DHT22 probes. */
export const SENSOR_SPECS: Readonly<Record<string, SensorMetricSpec>> = {
  P1: { slot: 0, label: 'PM10', unit: 'µg/m³', scale: 1, min: 0, max: 1000 },
  P2: { slot: 1, label: 'PM2.5', unit: 'µg/m³', scale: 1, min: 0, max: 500 },
  temperature: { slot: 2, label: 'Temperature', unit: '°C', scale: 1, min: -50, max: 60 },
  humidity: { slot: 3, label: 'Humidity', unit: '%', scale: 1, min: 0, max: 100 },
  pressure_at_sealevel: { slot: 4, label: 'Pressure', unit: 'hPa', scale: 0.01, min: 850, max: 1090 },
  noise_LAeq: { slot: 5, label: 'Noise', unit: 'dB(A)', scale: 1, min: 15, max: 135 },
};
const SLOT_META: readonly SensorMetricSpec[] = [
  SENSOR_SPECS.P1, SENSOR_SPECS.P2, SENSOR_SPECS.temperature,
  SENSOR_SPECS.humidity, SENSOR_SPECS.pressure_at_sealevel, SENSOR_SPECS.noise_LAeq,
];

/** Fast UTC parser for Sensor.Community "YYYY-MM-DD HH:MM:SS" timestamps without string-replace allocations. */
export function parseSensorTs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || raw.length < 19) return undefined;
  if (raw.length === 19 && raw.charCodeAt(4) === 45 && raw.charCodeAt(7) === 45 && raw.charCodeAt(13) === 58 && raw.charCodeAt(16) === 58) {
    const t = Date.UTC(+raw.slice(0, 4), +raw.slice(5, 7) - 1, +raw.slice(8, 10), +raw.slice(11, 13), +raw.slice(14, 16), +raw.slice(17, 19));
    if (Number.isFinite(t)) return t;
  }
  const iso = raw.includes('T') ? raw : raw.replace(' ', 'T');
  const t = Date.parse(iso.endsWith('Z') || /[+-]\d\d:?\d\d$/.test(iso) ? iso : iso + 'Z');
  return Number.isFinite(t) ? t : undefined;
}

interface LocBucket {
  lat: number;
  lon: number;
  t: number;
  vals: Float64Array;
  ts: Float64Array;
  count: number;
}

/**
 * Single-pass O(N) Sensor.Community filter & per-location merger:
 * - Numeric bbox + indoor pre-check runs before timestamp parsing or bucket allocation
 * - Per-metric timestamp tracking matches chronological merge without O(N log N) full-array sort
 * - Hardware spike outliers are rejected and bounded at `maxLocations`
 */
export function parseSensorCommunity(
  rows: unknown,
  bounds = { south: SC_SOUTH, north: SC_NORTH, west: SC_WEST, east: SC_EAST },
  maxLocations = MAX_SENSOR_LOCATIONS,
): Entity[] {
  if (!Array.isArray(rows) || !rows.length) return [];
  const { south, north, west, east } = bounds;
  const by = new Map<string | number, LocBucket>();

  for (let i = 0; i < rows.length; i++) {
    const s = rows[i];
    const loc = s?.location;
    if (!loc || loc.indoor || loc.id == null) continue;
    const lat = +loc.latitude, lon = +loc.longitude;
    if (!(lat >= south && lat <= north && lon >= west && lon <= east)) continue;
    const vals = s.sensordatavalues;
    if (!Array.isArray(vals) || !vals.length) continue;
    const t = parseSensorTs(s.timestamp);
    if (t === undefined) continue;

    let b = by.get(loc.id);
    for (let j = 0; j < vals.length; j++) {
      const v = vals[j];
      const spec = v ? SENSOR_SPECS[v.value_type] : undefined;
      if (!spec) continue;
      const scaled = +v.value * spec.scale;
      if (!Number.isFinite(scaled) || scaled < spec.min || scaled > spec.max) continue;
      if (!b) {
        if (by.size >= maxLocations) by.delete(by.keys().next().value!);
        const fv = new Float64Array(6); fv.fill(NaN);
        b = { lat, lon, t, vals: fv, ts: new Float64Array(6), count: 0 };
        by.set(loc.id, b);
      }
      const k = spec.slot;
      if (t >= b.ts[k]) {
        if (Number.isNaN(b.vals[k])) b.count++;
        b.vals[k] = scaled;
        b.ts[k] = t;
      }
      if (t > b.t) { b.t = t; b.lat = lat; b.lon = lon; }
    }
  }

  const out: Entity[] = [];
  for (const [id, b] of by) {
    if (!b.count) continue;
    const rRows: [string, number, string][] = [];
    for (let k = 0; k < 6; k++) {
      const v = b.vals[k];
      if (!Number.isNaN(v)) rRows.push([SLOT_META[k].label, v, SLOT_META[k].unit]);
    }
    out.push({
      id: 'sensor-community:' + id,
      kind: 'sensor',
      source: 'sensor-community',
      basis: 'observed',
      label: 'Community air sensor',
      lat: b.lat,
      lon: b.lon,
      t: b.t,
      props: { readings: readings(rRows), status: 'Sensor.Community (location rounded by provider)' },
    });
  }
  return out;
}

const f2c = (f: number | null | undefined) => (f == null ? undefined : (f - 32) / 1.8);

const asos = defineAdapter({
  id: 'asos',
  intervalMs: 10 * 60e3,
  async poll(ctx) {
    if (OMIT.has('asos')) return ctx.setEntities([]);
    const d = await ctx.json(`https://aviationweather.gov/api/data/metar?bbox=${B.south},${B.west},${(B.north + 0.02).toFixed(2)},${(B.east + 0.04).toFixed(2)}&format=json`), out: Entity[] = [];
    for (const m of d ?? []) {
      const t = ts(m.obsTime); if (!t || Date.now() - t > 3 * 3600e3) continue;
      const base = (m.clouds ?? []).find((c: any) => /BKN|OVC|VV/.test(c.cover))?.base, vis = /^[\d.]+/.exec(String(m.visib ?? ''))?.[0];
      out.push({
        id: 'asos:' + m.icaoId, kind: 'sensor', source: 'asos', basis: 'observed', label: `${String(m.name).split(',')[0].replace(/ (Intl|Arpt|Fld)\b/g, (x) => ({ ' Intl': ' Airport', ' Arpt': ' Airport', ' Fld': ' Field' }[x] ?? x))} weather station`, lat: m.lat, lon: m.lon, t,
        props: { readings: readings([['Temperature', m.temp, '°C'], ['Dew point', m.dewp, '°C'], ['Wind', m.wspd == null ? undefined : m.wspd * MPS_PER_KNOT, 'm/s'], ['Gust', m.wgst == null ? undefined : m.wgst * MPS_PER_KNOT, 'm/s'], ['Wind from', typeof m.wdir === 'number' ? m.wdir : undefined, '°'], ['Pressure', m.slp ?? m.altim, 'hPa'], ['Visibility', vis ? +vis * 1.609344 : undefined, 'km'], ['Ceiling', base == null ? undefined : base * 0.3048, 'm']]), status: m.fltCat, raw: m.rawOb },
      });
    }
    if (!out.length) throw new Error('no METARs in bounds');
    ctx.setEntities(out);
  },
});

/** Volunteer rain and snow gauges, once a day. Locations are coarsened: they are people's homes. */
const cocorahs = defineAdapter({
  id: 'cocorahs',
  intervalMs: 60 * 60e3,
  async poll(ctx) {
    const us = (t: number) => { const [y, m, d] = localDate(t).split('-'); return `${m}/${d}/${y}`; }, now = Date.now();
    const states = CITY.areas?.states ?? []; if (!states.length) return ctx.setEntities([]);
    const reports: any[] = [];
    for (const st of states) reports.push(...(JSON.parse(await ctx.text(`https://data.cocorahs.org/export/exportreports.aspx?ReportType=Daily&dtf=1&Format=JSON&State=${st}&ReportDateType=reportdate&StartDate=${us(now - 864e5)}&EndDate=${us(now)}&TimesInGMT=False`, { timeoutMs: 40000 })).data?.reports ?? []));
    const latest = new Map<string, any>();
    for (const x of reports) {
      if (!inBounds(x.lat, x.lng) || x.totalpcpn == null || +x.totalpcpn < 0) continue;
      const p = latest.get(x.st_num); if (!p || x.obs_date > p.obs_date) latest.set(x.st_num, x);
    }
    const out: Entity[] = [];
    for (const x of latest.values()) {
      const m = /(\d+):(\d+) (AM|PM)/.exec(x.obs_time) ?? ['', '7', '00', 'AM'], h = (+m[1] % 12) + (m[3] === 'PM' ? 12 : 0), t = localTime(`${x.obs_date} ${String(h).padStart(2, '0')}:${m[2]}`); if (!t) continue;
      out.push({ id: 'cocorahs:' + x.st_num, kind: 'sensor', source: 'cocorahs', basis: 'observed', label: `Rain gauge, ${String(x.st_name).replace(/ [\d.]+ [NSEW]+$/, '')}`, lat: Math.round(x.lat * 100) / 100, lon: Math.round(x.lng * 100) / 100, t, props: { readings: readings([['24-hour precipitation', +x.totalpcpn * 25.4, 'mm'], ['New snow', x.newsnow != null && x.newsnow !== 'NA' ? +x.newsnow * 25.4 : undefined, 'mm'], ['Snow depth', x.totalsnowdepth != null && x.totalsnowdepth !== 'NA' ? +x.totalsnowdepth * 25.4 : undefined, 'mm']]), status: 'CoCoRaHS volunteer (location approximate)' } });
    }
    ctx.setEntities(out.slice(0, 250));
    if (out.length) {
      const v = [...latest.values()], mean = (k: string) => { const n = v.map((x) => +x[k]).filter(Number.isFinite); return n.length ? Math.round(n.reduce((a, b) => a + b, 0) / n.length * 254) / 10 : undefined; };
      ctx.env('rainGauges', JSON.parse(JSON.stringify({ gauges: v.length, meanPrecipMm: mean('totalpcpn'), maxPrecipMm: Math.round(Math.max(...v.map((x) => +x.totalpcpn)) * 254) / 10, meanSnowDepthMm: mean('totalsnowdepth') })), Math.max(...out.map((e) => e.t)));
    }
  },
});

const sensorCommunity = defineAdapter({
  id: 'sensor-community',
  intervalMs: 5 * 60e3,
  async poll(ctx) {
    const d = await ctx.json<any[]>(`https://data.sensor.community/airrohr/v1/filter/area=${CENTER.lat.toFixed(3)},${CENTER.lon.toFixed(3)},${REACH_KM}`, { timeoutMs: 30000 });
    // an empty list is a truthful answer: some cities have very few of these
    ctx.setEntities(parseSensorCommunity(d));
  },
});

/** Keyed networks. Each is dormant until its key exists. Shapes follow the providers' published API docs. */
const purpleair = defineAdapter({
  id: 'purpleair',
  intervalMs: 20 * 60e3, // points-metered API: fetch sparingly
  requires: ['PURPLEAIR_API_KEY'],
  async poll(ctx) {
    const d = await ctx.json(`https://api.purpleair.com/v1/sensors?fields=name,latitude,longitude,last_seen,pm2.5_10minute,humidity,temperature,confidence&location_type=0&max_age=3600&nwlng=${B.west}&nwlat=${B.north}&selng=${B.east}&selat=${B.south}`, { headers: { 'x-api-key': ctx.secret('PURPLEAIR_API_KEY')! } });
    const ix = (n: string) => d.fields.indexOf(n), out: Entity[] = [];
    for (const r of d.data) {
      const lat = r[ix('latitude')], lon = r[ix('longitude')], pm = r[ix('pm2.5_10minute')], rh = r[ix('humidity')]; if (lat == null || pm == null || (r[ix('confidence')] ?? 100) < 70) continue;
      out.push({ id: 'purpleair:' + r[ix('sensor_index')], kind: 'sensor', source: 'purpleair', basis: 'observed', label: 'PurpleAir sensor', lat: Math.round(lat * 500) / 500, lon: Math.round(lon * 500) / 500, t: r[ix('last_seen')] * 1000, props: { readings: readings([['PM2.5, EPA corrected', rh == null ? undefined : Math.max(0, 0.524 * pm - 0.0862 * rh + 5.75), 'µg/m³'], ['PM2.5, raw', pm, 'µg/m³'], ['Humidity', rh, '%']]) } });
    }
    ctx.setEntities(out.slice(0, 400));
  },
});

const openaq = defineAdapter({
  id: 'openaq',
  intervalMs: 30 * 60e3,
  requires: ['OPENAQ_API_KEY'],
  async poll(ctx) {
    const headers = { 'x-api-key': ctx.secret('OPENAQ_API_KEY')! }, API = 'https://api.openaq.org/v3';
    const l = await ctx.json(`${API}/locations?bbox=${B.west},${B.south},${B.east},${B.north}&limit=100`, { headers }), out: Entity[] = [];
    const recent = l.results.filter((x: any) => x.isMonitor && ts(x.datetimeLast?.utc)! > Date.now() - 12 * 3600e3).slice(0, 25);
    for (const x of recent) {
      const s = new Map<number, any>(x.sensors.map((q: any) => [q.id, q.parameter])), m = await ctx.json(`${API}/locations/${x.id}/latest`, { headers });
      const ok = m.results.filter((r: any) => ts(r.datetime.utc)! > Date.now() - 12 * 3600e3); if (!ok.length) continue;
      out.push({ id: 'openaq:' + x.id, kind: 'sensor', source: 'openaq', basis: 'observed', label: `Air monitor, ${x.name}`, lat: x.coordinates.latitude, lon: x.coordinates.longitude, t: Math.max(...ok.map((r: any) => ts(r.datetime.utc)!)), props: { readings: readings(ok.map((r: any) => [s.get(r.sensorsId)?.displayName ?? '?', r.value, s.get(r.sensorsId)?.units ?? ''])), status: x.provider?.name } });
    }
    ctx.setEntities(out);
  },
});

const airnow = defineAdapter({
  id: 'airnow-sites',
  intervalMs: 30 * 60e3,
  requires: ['AIRNOW_API_KEY'],
  async poll(ctx) {
    const h = (t: number) => new Date(t).toISOString().slice(0, 13), now = Date.now();
    const d = await ctx.json<any[]>(`https://www.airnowapi.org/aq/data/?startDate=${h(now - 3 * 3600e3)}&endDate=${h(now)}&parameters=OZONE,PM25,PM10,NO2,CO,SO2&BBOX=${B.west},${B.south},${B.east},${B.north}&dataType=B&format=application/json&verbose=1&API_KEY=${encodeURIComponent(ctx.secret('AIRNOW_API_KEY')!)}`);
    const by = new Map<string, any[]>(); for (const x of d) by.set(x.FullAQSCode, [...(by.get(x.FullAQSCode) ?? []), x]);
    ctx.setEntities([...by].map(([id, xs]): Entity => {
      const latest = new Map<string, any>(); for (const x of xs.sort((a, b) => (a.UTC < b.UTC ? -1 : 1))) latest.set(x.Parameter, x);
      const v = [...latest.values()]; return { id: 'airnow-sites:' + id, kind: 'sensor', source: 'airnow-sites', basis: 'observed', label: `Air monitor, ${v[0].SiteName}`, lat: v[0].Latitude, lon: v[0].Longitude, t: Date.parse(v.at(-1).UTC + 'Z'), props: { readings: readings(v.map((x) => [x.Parameter, x.Value, String(x.Unit).toLowerCase()])), aqi: Math.max(...v.map((x) => x.AQI ?? 0)) } };
    }));
  },
});

const phenocam = defineAdapter({
  id: 'phenocam',
  intervalMs: 30 * 60e3,
  async poll(ctx) {
    if (OMIT.has('phenocam')) return ctx.setEntities([]);
    let cams = ctx.cacheGet<any[]>('cams');
    if (!cams) {
      cams = [];
      let url: string | null = 'https://phenocam.nau.edu/api/cameras/?format=json&limit=1000';
      while (url && url.startsWith('https://phenocam.nau.edu/')) {
        const d: any = await ctx.json(url, { timeoutMs: 120000 });
        // keep only site facts: the API also carries contact details, which we do not retain
        for (const c of d.results) if (c.active && c.Lat && inBounds(c.Lat, c.Lon, 0.02)) cams.push({ id: c.Sitename, lat: c.Lat, lon: c.Lon, last: c.date_last, name: c.sitemetadata?.site_description });
        url = d.next ? String(d.next).replace(/^http:/, 'https:') : null;
      }
      if (cams.length) ctx.cacheSet('cams', cams, 7 * 864e5);
    }
    if (!cams.length) throw new Error('no active PhenoCams in bounds');
    ctx.setEntities(cams.map((c): Entity => ({ id: 'phenocam:' + c.id, kind: 'camera', source: 'phenocam', basis: 'observed', label: `PhenoCam, ${plain(c.name || c.id, 70)}`, lat: c.lat, lon: c.lon, t: localTime(c.last + ' 12:00') ?? Date.now(), props: { image: `https://phenocam.nau.edu/data/latest/${c.id}.jpg`, url: `https://phenocam.nau.edu/webcam/sites/${c.id}/`, status: 'Watches leaves change with the season' } })));
  },
});

export default [asos, cocorahs, sensorCommunity, purpleair, openaq, airnow, phenocam];
