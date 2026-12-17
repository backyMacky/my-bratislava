import { defineAdapter, ts, distM, plain, xmlAll, xmlText, bearing } from '../../core/adapter.ts';
import { BOUNDS, CENTER, type CityEvent, type Entity } from '../../../../shared/model.ts';
import { CITY } from '../../../../shared/city.ts';
import { readings } from '../env/_readings.ts';

const OMIT = new Set(CITY.text?.omitSources ?? []);
/** The Atlantic tsunami centre covers the US East and Gulf coasts (-100°..-50° W, > 15° N). A city off that coast hears nothing from it. */
const EAST = CITY.center.lon > -100 && CITY.center.lon < -50 && CITY.center.lat > 15;
const COAST = new RegExp(['East Coast', 'Atlantic', ...(CITY.areas?.counties ?? []).map((c) => c.state), ...(CITY.areas?.coast ?? [])].map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'i');

const tsunami = defineAdapter({
  id: 'tsunami',
  intervalMs: 5 * 60e3,
  async poll(ctx) {
    if (!EAST || OMIT.has('tsunami')) return ctx.setEvents([]);
    const x = await ctx.text('https://www.tsunami.gov/events/xml/PAAQAtom.xml'), ev: CityEvent[] = [];
    if (!/<feed/.test(x)) throw new Error('tsunami feed is not Atom');
    for (const e of xmlAll(x, 'entry')) {
      const text = plain(e.inner, 4000), cat = /Category:\s*(Warning|Watch|Advisory|Information|Threat)/i.exec(text)?.[1] ?? /\b(Warning|Watch|Advisory)\b/.exec(xmlText(x, 'title'))?.[1], t = ts(xmlText(e.inner, 'updated'));
      // only what concerns this coast; Pacific bulletins are not an Atlantic city's business
      if (!cat || !t || /Information/i.test(cat) || !COAST.test(text) || Date.now() - t > 864e5) continue;
      ev.push({ id: 'tsunami:' + t, kind: 'weather-alert', source: 'tsunami', title: `Tsunami ${cat.toLowerCase()}, US East Coast`, detail: plain(text, 400), t, severity: /Warning/i.test(cat) ? 3 : 2, basis: 'observed', url: 'https://www.tsunami.gov/', expires: t + 864e5, props: {} });
    }
    ctx.setEvents(ev);
    ctx.env('tsunami', { active: ev.length, latest: xmlText(x, 'title') }, ts(xmlText(x, 'updated')) ?? Date.now());
  },
});

/** Weather balloons heard by SondeHub volunteers. Receiver callsigns and positions are not kept. */
const sondes = defineAdapter({
  id: 'radiosondes',
  intervalMs: 2 * 60e3,
  async poll(ctx) {
    const d = await ctx.json<Record<string, any>>(`https://api.v2.sondehub.org/sondes?lat=${CENTER.lat}&lon=${CENTER.lon}&distance=450000&last=10800`), out: Entity[] = [], now = Date.now();
    for (const [serial, s] of Object.entries(d ?? {})) {
      const t = ts(s?.datetime); if (!t || now - t > 3 * 36e5 || typeof s.lat !== 'number' || typeof s.lon !== 'number' || !Number.isFinite(s.lat) || !Number.isFinite(s.lon)) continue;
      const age = now - t, down = s.vel_v < -1;
      out.push({ id: 'radiosondes:' + serial, kind: 'other', source: 'radiosondes', basis: 'observed', label: `Weather balloon ${s.type ?? ''}`.trim(), lat: s.lat, lon: s.lon, alt: s.alt, heading: s.heading, speed: s.vel_h, t, expires: t + 3 * 36e5, props: { layer: 'sky', class: 'balloon', status: age > 15 * 60e3 ? 'last heard' : down ? 'falling' : 'rising', readings: readings([['Altitude', s.alt != null ? s.alt / 1000 : undefined, 'km'], ['Temperature', s.temp, '°C'], ['Humidity', s.humidity, '%'], ['Vertical speed', s.vel_v, 'm/s'], ['Wind', s.vel_h, 'm/s']]), km: Math.round(distM(s.lat, s.lon, CENTER.lat, CENTER.lon) / 1000), toward: Math.round(bearing(CENTER.lat, CENTER.lon, s.lat, s.lon)), url: `https://sondehub.org/${serial}` } });
    }
    ctx.setEntities(out);
  },
});

const SEISMIC_NETWORKS: Readonly<Record<string, string>> = {
  NE: 'New England Seismic Network',
  NP: 'USGS strong motion',
  PN: 'school seismograph',
  LD: 'Lamont-Doherty Cooperative Seismographic Network',
  N4: 'Central and Eastern US Network',
  US: 'USGS National Seismic Network',
  IU: 'Global Seismographic Network',
  II: 'Global Seismographic Network (IDA/IRIS)',
  SK: 'Slovak National Network of Seismic Stations',
  OE: 'Austrian Seismic Network',
  HU: 'Hungarian National Seismological Network',
  CZ: 'Czech Regional Seismic Network',
  GE: 'GEOFON Global Seismic Network',
  CH: 'Swiss Seismological Service',
  GR: 'German Regional Seismic Network',
  IV: 'Italian National Seismic Network',
  PL: 'Polish Seismological Network',
  RO: 'Romanian Seismic Network',
};

/** Parse standard FDSNWS `format=text` station tables (`#Network|Station|Latitude|Longitude|Elevation|SiteName|StartTime|EndTime`). */
export function parseSeismographText(texts: readonly string[], now = Date.now()): Entity[] {
  const out = new Map<string, Entity>();
  for (let tIdx = 0; tIdx < texts.length; tIdx++) {
    const txt = texts[tIdx];
    if (!txt) continue;
    const lines = txt.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith('#')) continue;
      const [net, sta, la, lo, el, name, , endStr] = line.split('|');
      if (!net || !sta || net === 'SY') continue;
      if (endStr) {
        const endT = ts(endStr);
        if (endT !== undefined && endT < now) continue; // decommissioned station
      }
      const lat = +la, lon = +lo, alt = +el;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
      if (out.has(key)) continue;
      out.set(key, {
        id: `seismographs:${net}-${sta}`,
        kind: 'sensor',
        source: 'seismographs',
        basis: 'observed',
        label: `Seismograph, ${(name ?? sta).trim()}`,
        lat,
        lon,
        alt: Number.isFinite(alt) ? alt : undefined,
        t: now,
        props: { network: SEISMIC_NETWORKS[net] ?? net, station: sta },
      });
    }
  }
  return [...out.values()];
}

const seismographs = defineAdapter({
  id: 'seismographs',
  intervalMs: 24 * 3600e3,
  async poll(ctx) {
    const q = `minlatitude=${BOUNDS.south}&maxlatitude=${BOUNDS.north}&minlongitude=${BOUNDS.west}&maxlongitude=${BOUNDS.east}&level=station&format=text&endafter=${new Date().toISOString().slice(0, 10)}`;
    // Query EarthScope/IRIS and European GFZ GEOFON EIDA concurrently so both North American and European national networks resolve.
    const [iris, geofon] = await Promise.allSettled([
      ctx.text(`https://service.iris.edu/fdsnws/station/1/query?${q}`),
      ctx.text(`https://geofon.gfz.de/fdsnws/station/1/query?${q}`),
    ]);
    if (iris.status === 'rejected' && geofon.status === 'rejected') throw iris.reason;
    const texts: string[] = [];
    if (iris.status === 'fulfilled') texts.push(iris.value);
    if (geofon.status === 'fulfilled') texts.push(geofon.value);
    const stations = parseSeismographText(texts);
    // An empty list is valid for small bounds without a permanent vault; avoid throwing permanent error state when FDSN responded 200/204.
    ctx.setEntities(stations);
  },
});

// earthquakes are in earth.ts beside this file
export default [tsunami, sondes, seismographs];
