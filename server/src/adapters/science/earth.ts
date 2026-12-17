import { defineAdapter, ts, distM } from '../../core/adapter.ts';
import { CENTER, type CityEvent } from '../../../../shared/model.ts';
import { CITY } from '../../../../shared/city.ts';

/** European-Mediterranean Seismological Centre (EMSC) covers M1+ regional seismicity across Europe where USGS only lists ~M4+. */
export const isEuroMedRegion = (lat: number, lon: number) => lon >= -30 && lon <= 60 && lat >= 25 && lat <= 72;

function titleRegion(s: string): string {
  if (!s) return 'unknown region';
  if (s !== s.toUpperCase()) return s;
  return s.toLowerCase().replace(/(^|[\s,(/-])([a-z])/g, (_, a, b) => a + b.toUpperCase());
}

function classifyEventType(p: any): string | undefined {
  if (typeof p.type === 'string') {
    if (p.type === 'earthquake') return 'earthquake';
    if (/quarry|explosion|mine/i.test(p.type)) return p.type;
    return undefined;
  }
  // EMSC FDSNWS `evtype` codes: ke/fe/de/se/ue = earthquake; km/sm/fm/um = mining/quarry; kx/sx/ux = explosion
  const ev = String(p.evtype ?? 'ke').toLowerCase();
  if (ev.endsWith('e')) return 'earthquake';
  if (ev.endsWith('m')) return 'quarry blast';
  if (ev.endsWith('x')) return 'explosion';
  return undefined;
}

export interface QuakeBatch {
  features: readonly any[];
  local: boolean;
  catalog: 'usgs' | 'emsc';
}

/**
 * Normalizes and cross-catalog deduplicates USGS + EMSC FDSNWS GeoJSON earthquake features:
 * - Converts EMSC negative-elevation `coordinates[2]` / positive `properties.depth` consistently to positive `depthKm`
 * - Deduplicates overlapping USGS + EMSC reports of the same seismic event (within 60s and 50 km)
 */
export function parseEarthquakeBatches(
  batches: readonly QuakeBatch[],
  now = Date.now(),
  center = CENTER,
  cityName = CITY.name,
): CityEvent[] {
  const byId = new Map<string, CityEvent>();
  const accepted: { t: number; lat: number; lon: number; mag: number }[] = [];

  for (let b = 0; b < batches.length; b++) {
    const { features, local, catalog } = batches[b];
    if (!Array.isArray(features)) continue;
    for (let i = 0; i < features.length; i++) {
      const f = features[i];
      const p = f?.properties, coords = f?.geometry?.coordinates;
      const id = String(f?.id ?? p?.unid ?? '');
      if (!id || !p || !Array.isArray(coords) || coords.length < 2 || byId.has(id)) continue;

      const lon = +coords[0], lat = +coords[1];
      const mag = +p.mag;
      const t = ts(p.time);
      const evKind = classifyEventType(p);
      if (!t || !evKind || !Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(mag)) continue;
      if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;

      const distMeters = distM(lat, lon, center.lat, center.lon);
      const km = Math.round(distMeters / 1000);
      if (local && km > 420) continue;
      if (!local && mag < 6 && km > 1500) continue;

      // Cross-catalog deduplication: skip an EMSC event when USGS already reported the same quake within 60s and 50 km
      let duplicate = false;
      for (let j = 0; j < accepted.length; j++) {
        const a = accepted[j];
        if (Math.abs(t - a.t) <= 60_000 && Math.abs(mag - a.mag) <= 0.8 && distM(lat, lon, a.lat, a.lon) <= 50_000) {
          duplicate = true;
          break;
        }
      }
      if (duplicate) continue;

      // EMSC stores negative elevation in coordinates[2] and positive depth in properties.depth; USGS stores positive depth in coordinates[2]
      const rawDepth = typeof p.depth === 'number' && Number.isFinite(p.depth) ? Math.abs(p.depth) : Math.abs(+(coords[2] ?? 0));
      const depthKm = Number.isFinite(rawDepth) ? Math.round(rawDepth * 10) / 10 : 0;
      const place = plainPlace(p.place ? String(p.place) : titleRegion(String(p.flynn_region ?? '')));
      const url = typeof p.url === 'string' && p.url.startsWith('https://')
        ? p.url
        : catalog === 'emsc' && p.source_id
          ? `https://www.emsc-csem.org/Earthquake_information/earthquake.php?id=${encodeURIComponent(String(p.source_id))}`
          : undefined;

      accepted.push({ t, lat, lon, mag });
      byId.set(id, {
        id: 'usgs-earthquakes:' + id,
        kind: 'earthquake',
        source: 'usgs-earthquakes',
        title: `Magnitude ${mag.toFixed(1)} ${evKind === 'earthquake' ? 'earthquake' : evKind}, ${place}`,
        detail: `${km} km from ${cityName}, ${Math.round(depthKm)} km deep.${p.felt ? ` ${p.felt} people reported feeling it.` : ''}`,
        lat,
        lon,
        place,
        t,
        start: t,
        severity: local ? (mag >= 3.5 ? 2 : mag >= 2.3 ? 1 : 0) : 0,
        basis: now - t < 2 * 864e5 ? 'observed' : 'historical',
        url,
        expires: t + (local ? 14 : 3) * 864e5,
        props: { mag, depthKm, km, felt: p.felt ?? undefined, local, catalog },
      });
    }
  }

  return [...byId.values()].sort((a, b) => b.t - a.t);
}

const plainPlace = (s: string) => s.replace(/\s+/g, ' ').trim() || 'regional seismic zone';

/** Earthquakes within 400 km of the city (USGS + EMSC in Europe), and the significant ones anywhere. */
export default defineAdapter({
  id: 'usgs-earthquakes',
  intervalMs: 5 * 60e3,
  async poll(ctx) {
    const now = Date.now(), start = new Date(now - 14 * 864e5).toISOString().slice(0, 10);
    const euroMed = isEuroMedRegion(CENTER.lat, CENTER.lon);
    const tasks: Promise<any>[] = [
      ctx.json(`https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&latitude=${CENTER.lat}&longitude=${CENTER.lon}&maxradiuskm=400&starttime=${start}&orderby=time&limit=100`),
      ctx.json('https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/significant_week.geojson'),
    ];
    if (euroMed) {
      tasks.push(ctx.json(`https://www.seismicportal.eu/fdsnws/event/1/query?format=json&lat=${CENTER.lat}&lon=${CENTER.lon}&maxradius=3.6&starttime=${start}&limit=100`));
    }
    const [nearRes, bigRes, emscRes] = await Promise.allSettled(tasks);
    if (nearRes.status === 'rejected' && (!euroMed || emscRes?.status === 'rejected')) {
      throw nearRes.reason;
    }
    const batches: QuakeBatch[] = [];
    if (nearRes.status === 'fulfilled') batches.push({ features: nearRes.value?.features ?? [], local: true, catalog: 'usgs' });
    if (euroMed && emscRes?.status === 'fulfilled') batches.push({ features: emscRes.value?.features ?? [], local: true, catalog: 'emsc' });
    if (bigRes.status === 'fulfilled') batches.push({ features: bigRes.value?.features ?? [], local: false, catalog: 'usgs' });

    ctx.setEvents(parseEarthquakeBatches(batches, now));
  },
});
