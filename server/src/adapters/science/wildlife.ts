import { defineAdapter, ts, plain, localDate, localTime } from '../../core/adapter.ts';
import { BOUNDS, CENTER, inBounds, type CityEvent, type Entity } from '../../../../shared/model.ts';

const ICON: Record<string, string> = {
  Aves: 'Bird', Mammalia: 'Mammal', Reptilia: 'Reptile', Amphibia: 'Amphibian', Actinopterygii: 'Fish',
  Insecta: 'Insect', Arachnida: 'Spider', Mollusca: 'Mollusk', Plantae: 'Plant', Fungi: 'Fungus',
  Animalia: 'Animal', Chromista: 'Seaweed', Protozoa: 'Slime mold',
};
const r3 = (v: number) => Math.round(v * 1000) / 1000;
const r1 = (v: number) => Math.round(v * 10) / 10;

/**
 * Zero-split coordinate parser & ~100 m privacy/display rounder (0.1° ~11 km when obscured).
 * Rejects NaN, out-of-range coordinates and (0, 0) null-island glitches without allocating split/map arrays.
 */
export function parseLatLon100m(
  raw: unknown,
  obscured: boolean,
  bounds = BOUNDS,
): { lat: number; lon: number } | undefined {
  if (typeof raw !== 'string') return undefined;
  const comma = raw.indexOf(',');
  if (comma <= 0 || comma >= raw.length - 1) return undefined;
  const lat = +raw.slice(0, comma), lon = +raw.slice(comma + 1);
  if (
    !Number.isFinite(lat) || !Number.isFinite(lon) ||
    lat < bounds.south || lat > bounds.north ||
    lon < bounds.west || lon > bounds.east ||
    (Math.abs(lat) < 1e-4 && Math.abs(lon) < 1e-4)
  ) return undefined;
  return obscured
    ? { lat: r1(lat), lon: r1(lon) }
    : { lat: r3(lat), lon: r3(lon) };
}

export function validTaxon(taxon: any): { sci: string; common?: string; group: string; threatened?: true } | undefined {
  if (!taxon || typeof taxon !== 'object') return undefined;
  if (taxon.id === 43584) return undefined; // Homo sapiens excluded
  const sci = typeof taxon.name === 'string' ? taxon.name.trim() : '';
  if (sci.length < 2 || /^Homo sapiens\b/i.test(sci)) return undefined;
  const rawCommon = typeof taxon.preferred_common_name === 'string' ? taxon.preferred_common_name.trim() : '';
  const group = ICON[String(taxon.iconic_taxon_name ?? '')] ?? 'Living thing';
  return {
    sci,
    common: rawCommon || undefined,
    group,
    threatened: taxon.threatened ? true : undefined,
  };
}

export function parseInaturalistResults(
  batches: readonly (readonly any[])[],
  now = Date.now(),
  bounds = BOUNDS,
): { entities: Entity[]; groups: Record<string, number>; newestT: number } {
  const seenIds = new Set<string | number>();
  const out: Entity[] = [];
  const groups: Record<string, number> = {};
  let newestT = 0;

  for (let b = 0; b < batches.length; b++) {
    const list = batches[b];
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i++) {
      const o = list[i];
      const id = o?.id;
      if (id == null || seenIds.has(id)) continue;
      const t = ts(o.time_observed_at);
      if (!t || now - t > 50 * 36e5 || t > now + 36e5) continue;
      const obscured = Boolean(o.obscured);
      const pos = parseLatLon100m(o.location, obscured, bounds);
      if (!pos) continue;
      const tax = validTaxon(o.taxon);
      if (!tax) continue;

      seenIds.add(id);
      let image: string | undefined;
      const photos = o.photos;
      if (Array.isArray(photos)) {
        for (let p = 0; p < photos.length; p++) {
          const ph = photos[p];
          if (ph && String(ph.license_code ?? '').toLowerCase() === 'cc0' && typeof ph.url === 'string' && ph.url.startsWith('https://')) {
            image = ph.url.replace('/square.', '/medium.');
            break;
          }
        }
      }

      groups[tax.group] = (groups[tax.group] ?? 0) + 1;
      if (t > newestT) newestT = t;
      out.push({
        id: 'inaturalist:' + id,
        kind: 'wildlife',
        source: 'inaturalist',
        basis: 'observed',
        label: tax.common ?? tax.sci,
        lat: pos.lat,
        lon: pos.lon,
        t,
        expires: t + 50 * 36e5,
        props: {
          group: tax.group,
          species: tax.sci,
          status: o.quality_grade === 'research' ? 'Identification confirmed' : 'Awaiting identification',
          threatened: tax.threatened,
          obscured: obscured || undefined,
          precision: obscured ? 'hidden within about 20 km' : 'about 100 m',
          image,
          url: `https://www.inaturalist.org/observations/${id}`,
        },
      });
    }
  }

  return { entities: out, groups, newestT: newestT || now };
}

/**
 * iNaturalist, last 48 hours. People are excluded, positions are rounded to about 100 m, and whatever iNaturalist
 * obscured (threatened species, observer's choice) stays obscured. No observer names; photos only when CC0.
 */
const inat = defineAdapter({
  id: 'inaturalist',
  intervalMs: 15 * 60e3,
  async poll(ctx) {
    const now = Date.now(), fields = '(id:!t,quality_grade:!t,time_observed_at:!t,location:!t,obscured:!t,uri:!t,taxon:(id:!t,name:!t,preferred_common_name:!t,iconic_taxon_name:!t,threatened:!t),photos:(url:!t,license_code:!t))';
    const base = `https://api.inaturalist.org/v2/observations?nelat=${BOUNDS.north}&nelng=${BOUNDS.east}&swlat=${BOUNDS.south}&swlng=${BOUNDS.west}&d1=${localDate(now - 2 * 864e5)}&order_by=created_at&order=desc&captive=false&geo=true&without_taxon_id=43584&quality_grade=research,needs_id&per_page=200&fields=${fields}`;
    // Fetch animal and plant/fungi batches concurrently; survive a partial timeout if one query still succeeds.
    const [aRes, bRes] = await Promise.allSettled([
      ctx.json(base + '&iconic_taxa=Aves,Mammalia,Reptilia,Amphibia,Actinopterygii,Mollusca,Animalia,Insecta,Arachnida', { timeoutMs: 40000 }),
      ctx.json(base.replace('per_page=200', 'per_page=80') + '&iconic_taxa=Plantae,Fungi,Chromista,Protozoa', { timeoutMs: 40000 }),
    ]);
    if (aRes.status === 'rejected' && bRes.status === 'rejected') throw aRes.reason;
    const a = aRes.status === 'fulfilled' ? aRes.value : { results: [], total_results: 0 };
    const b = bRes.status === 'fulfilled' ? bRes.value : { results: [], total_results: 0 };
    const { entities, groups, newestT } = parseInaturalistResults([a?.results ?? [], b?.results ?? []], now, BOUNDS);
    ctx.setEntities(entities);
    ctx.env('wildlife', { observations48h: (a?.total_results ?? 0) + (b?.total_results ?? 0), shown: entities.length, groups }, newestT);
  },
});

const ebird = defineAdapter({
  id: 'ebird',
  intervalMs: 30 * 60e3,
  requires: ['EBIRD_API_KEY'],
  async poll(ctx) {
    const headers = { 'x-ebirdapitoken': ctx.secret('EBIRD_API_KEY')! }, q = `lat=${CENTER.lat.toFixed(3)}&lng=${CENTER.lon.toFixed(3)}&dist=30&back=2&maxResults=400`;
    const [recentRes, notableRes] = await Promise.allSettled([
      ctx.json<any[]>(`https://api.ebird.org/v2/data/obs/geo/recent?${q}&hotspot=true`, { headers }),
      ctx.json<any[]>(`https://api.ebird.org/v2/data/obs/geo/recent/notable?${q}&hotspot=true&detail=simple`, { headers }),
    ]);
    if (recentRes.status === 'rejected' && notableRes.status === 'rejected') throw recentRes.reason;
    const recent = recentRes.status === 'fulfilled' ? recentRes.value : [];
    const notable = notableRes.status === 'fulfilled' ? notableRes.value : [];
    const rare = new Set(notable.map((o) => o.speciesCode)), rareEmitted = new Set<string>(), seen = new Set<string>(), out: Entity[] = [], ev: CityEvent[] = [];
    for (const o of [...notable, ...recent]) {
      const t = localTime(o.obsDt), key = o.locId + o.speciesCode;
      if (!t || o.locationPrivate || o.obsValid === false || seen.has(key) || !inBounds(o.lat, o.lng)) continue;
      seen.add(key);
      out.push({ id: `ebird:${key}`, kind: 'wildlife', source: 'ebird', basis: 'observed', label: o.comName, lat: o.lat, lon: o.lng, t, expires: t + 50 * 36e5, props: { group: 'Bird', species: o.sciName, count: o.howMany, place: plain(o.locName, 60), notable: rare.has(o.speciesCode) || undefined, url: `https://ebird.org/hotspot/${o.locId}` } });
      if (rare.has(o.speciesCode) && !rareEmitted.has(o.speciesCode)) {
        rareEmitted.add(o.speciesCode);
        ev.push({ id: `ebird:rare-${o.speciesCode}-${localDate(t)}`, kind: 'wildlife', source: 'ebird', title: `Rare bird: ${o.comName} at ${plain(o.locName, 50)}`, lat: o.lat, lon: o.lng, place: plain(o.locName, 60), t, severity: 1, basis: 'observed', expires: t + 2 * 864e5, url: `https://ebird.org/hotspot/${o.locId}`, props: { code: o.speciesCode, species: o.sciName } });
      }
    }
    ctx.setEntities(out.slice(0, 400)); ctx.setEvents(ev.slice(0, 30));
  },
});

export default [inat, ebird];
