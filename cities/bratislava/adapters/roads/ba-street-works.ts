import { defineAdapter, plain, redact } from '../../../../server/src/core/adapter.ts';
import { inBounds, type CityEvent, type Entity } from '../../../../shared/model.ts';

const ARCGIS_ORG = 'https://services8.arcgis.com/pRlN1m0su5BYaFAS/arcgis/rest/services';

const STREET_WORKS_URL =
  `${ARCGIS_ORG}/Debarieriz%C3%A1cie_chodn%C3%ADkov_v_Bratislave_od_roku_2020/FeatureServer/0/query` +
  `?where=${encodeURIComponent("ROK_OPRAVY >= '2024'")}&outFields=OBJECTID,ObjectId2,ULICA,MESTSKA_CAST,LOKALIZACIA,TYP_PRACE,ROK_OPRAVY,OPRAVU_REALIZOVAL,STREET_VIEW&resultRecordCount=400&f=json`;

const PAAS_EV_URL =
  `${ARCGIS_ORG}/Mapa_nab_bodov_PAAS/FeatureServer/0/query?where=1%3D1&outFields=*&outSR=4326&f=json`;

const HOUR = 3600e3;
const DAY = 86400e3;

export interface PaasEvFeature {
  attributes?: {
    FID?: number | string;
    Lokalita?: string;
    Vlastnik_n?: string;
    Aktualny_s?: string;
    Pocet_nabi?: string | number;
    Typ_nabija?: string;
    Typ_nabi_1?: string;
  };
  geometry?: { x?: number; y?: number };
}

export interface BarrierFreeWorkRow {
  OBJECTID?: string | number;
  ObjectId2?: string | number;
  ULICA?: string;
  MESTSKA_CAST?: string;
  LOKALIZACIA?: string;
  TYP_PRACE?: string;
  ROK_OPRAVY?: string | number;
  OPRAVU_REALIZOVAL?: string;
  STREET_VIEW?: string;
}

/** Extract WGS84 [lat, lon] embedded in a municipal inspection panorama URL ('...@48.1655254,17.1263375,...'). */
export function extractPanoramaCoords(url: unknown): [lat: number, lon: number] | undefined {
  if (typeof url !== 'string' || !url) return undefined;
  const m = /@(-?\d{1,2}\.\d{3,}),(-?\d{1,3}\.\d{3,})/.exec(url);
  if (!m) return undefined;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  return Number.isFinite(lat) && Number.isFinite(lon) && inBounds(lat, lon) ? [lat, lon] : undefined;
}

/** Translate Slovak municipal work-type tags into concise display descriptions. */
export function summarizeWorkScope(raw: unknown): string {
  const s = plain(String(raw ?? '').normalize('NFC'), 100).toLowerCase();
  if (/nový chodník|novy chodnik/.test(s)) return 'New barrier-free sidewalk & crossing';
  if (/asfalt/.test(s)) return 'Asphalt resurfacing & curb ramp';
  if (/dlažb|dlazb/.test(s)) return 'Paved curb-ramp & tactile crossing';
  if (/výstražné|vystrazne|vodiace/.test(s)) return 'Tactile & barrier-free crossing upgrade';
  return 'Barrier-free crossing upgrade';
}

/** Parse active municipal PAAS EV charging hubs from Bratislava Open Data ArcGIS FeatureServer (CC BY 4.0). */
export function parsePaasEvFeatures(features: PaasEvFeature[], now = Date.now(), includePlanned = false): Entity[] {
  const out: Entity[] = [];
  const seen = new Set<string>();

  for (const f of features ?? []) {
    const a = f?.attributes;
    const lat = Number(f?.geometry?.y);
    const lon = Number(f?.geometry?.x);
    if (!a || !Number.isFinite(lat) || !Number.isFinite(lon) || !inBounds(lat, lon)) continue;

    const id = String(a.FID ?? '').trim();
    const loc = plain(String(a.Lokalita ?? '').normalize('NFC'), 85).trim();
    if (!id || !loc || seen.has(id)) continue;

    const state = plain(String(a.Aktualny_s ?? '').normalize('NFC'), 40);
    const active = !/príprav|priprav|planned/i.test(state);
    if (!active && !includePlanned) continue;
    seen.add(id);

    const rawPorts = Number.parseInt(String(a.Pocet_nabi ?? ''), 10);
    const ports = Number.isFinite(rawPorts) && rawPorts > 0 ? rawPorts : undefined;
    const plugs = /Type\s*2/i.test(String(a.Typ_nabi_1 ?? '')) ? 'Type 2' : undefined;

    out.push({
      id: 'ba-street-works:paas-ev-' + id,
      kind: 'ev',
      source: 'ba-street-works',
      basis: 'observed',
      label: `PAAS EV · ${loc}`,
      lat,
      lon,
      t: now,
      props: {
        network: plain(a.Vlastnik_n, 40) || 'PAAS / ZSE Drive',
        ...(ports ? { ports } : {}),
        ...(plugs ? { plugs } : {}),
        chargerType: plain(a.Typ_nabija, 40) || undefined,
        status: active ? 'In service' : 'Planned (PAAS)',
        url: 'https://paas.sk/',
      },
    });
  }
  return out;
}

/**
 * Parse geo-located City of Bratislava barrier-free sidewalk & crossing works (data.bratislava.sk, CC BY 4.0).
 * Deduplicates twin curb-ramp records at the same street + 5-decimal coordinate and uses Jan 1 00:00Z of ROK_OPRAVY
 * (the source layer publishes completion year only).
 */
export function parseBarrierFreeWorks(rows: BarrierFreeWorkRow[], now = Date.now()): CityEvent[] {
  const bySite = new Map<string, CityEvent>();
  const seenIds = new Set<string>();

  for (const r of rows ?? []) {
    if (!r) continue;
    const coords = extractPanoramaCoords(r.STREET_VIEW);
    if (!coords) continue;
    const [lat, lon] = coords;

    const id = String(r.OBJECTID ?? r.ObjectId2 ?? '').trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);

    const street = plain(String(r.ULICA ?? '').normalize('NFC'), 60).trim();
    const siteKey = `${street.toLowerCase()}|${lat.toFixed(5)}|${lon.toFixed(5)}`;
    const existing = bySite.get(siteKey);
    if (existing) {
      existing.props.ramps = (Number(existing.props.ramps) || 1) + 1;
      continue;
    }

    const borough = plain(String(r.MESTSKA_CAST ?? '').normalize('NFC').replace(/^Bratislava\s*[-–]\s*/i, ''), 50).trim();
    const locDetail = redact(plain(String(r.LOKALIZACIA ?? '').normalize('NFC'), 140));
    const scope = summarizeWorkScope(r.TYP_PRACE);
    const yearNum = Number.parseInt(String(r.ROK_OPRAVY ?? ''), 10);
    const year = Number.isFinite(yearNum) && yearNum >= 2020 && yearNum <= 2035 ? yearNum : 2025;
    // Documented year-only timestamp convention: Jan 1 00:00:00 UTC of ROK_OPRAVY (clamped to now)
    const t = Math.min(now, Date.UTC(year, 0, 1, 0, 0, 0));

    bySite.set(siteKey, {
      id: 'ba-street-works:curb-' + id,
      kind: 'public-works',
      source: 'ba-street-works',
      basis: 'historical',
      title: `${scope}${street ? `, ${street}` : ''} (${year})`,
      detail: [
        locDetail,
        borough ? `Borough: ${borough}` : '',
        r.OPRAVU_REALIZOVAL ? `Agency: ${plain(r.OPRAVU_REALIZOVAL, 30)}` : '',
        `completed ${year}`,
      ]
        .filter(Boolean)
        .join(' · '),
      lat,
      lon,
      place: borough || 'Bratislava',
      t,
      severity: 0,
      url: 'https://data.bratislava.sk/',
      expires: now + 2 * DAY,
      props: {
        year,
        ramps: 1,
        scope: plain(r.TYP_PRACE, 80) || undefined,
        agency: plain(r.OPRAVU_REALIZOVAL, 30) || 'SSÚC Bratislava',
      },
    });
  }

  return [...bySite.values()];
}

/**
 * Municipal street accessibility reconstructions (Debarierizácie chodníkov) & PAAS EV charging hubs
 * from City of Bratislava Open Data (data.bratislava.sk ArcGIS FeatureServer, CC BY 4.0, zero API key).
 */
export default defineAdapter({
  id: 'ba-street-works',
  intervalMs: 6 * HOUR,
  staleAfterMs: 24 * HOUR,
  async poll(ctx) {
    const now = Date.now();
    const [worksRes, evRes] = await Promise.allSettled([
      ctx.json<any>(STREET_WORKS_URL, { timeoutMs: 20e3 }),
      ctx.json<any>(PAAS_EV_URL, { timeoutMs: 20e3 }),
    ]);

    if (worksRes.status !== 'fulfilled' && evRes.status !== 'fulfilled') {
      throw new Error('both Bratislava street-works and PAAS EV FeatureServers failed');
    }

    const workRows: BarrierFreeWorkRow[] =
      worksRes.status === 'fulfilled' && Array.isArray(worksRes.value?.features)
        ? worksRes.value.features.map((f: any) => f?.attributes).filter(Boolean)
        : [];
    const evFeatures: PaasEvFeature[] =
      evRes.status === 'fulfilled' && Array.isArray(evRes.value?.features)
        ? evRes.value.features
        : [];

    const events = parseBarrierFreeWorks(workRows, now);
    const entities = parsePaasEvFeatures(evFeatures, now);

    if (!events.length && !entities.length) {
      throw new Error('no Bratislava street-works or PAAS EV records in bounds');
    }

    ctx.setEntities(entities);
    ctx.setEvents(events);
  },
});
