import { beforeEach, describe, expect, it } from 'vitest';
import { BOUNDS, inBounds, type CityEvent, type Entity, type EnvReading } from '../../../shared/model.ts';
import type { AdapterContext } from '../../../server/src/core/adapter.ts';

import newsAdapters, {
  canonicalNewsUrl,
  decodeXmlEntities,
  dedupeNewsAcrossOutlets,
  geoTagBratislavaHeadline,
  parseNews,
  pollNewsBatch,
  resetNewsBatchCache,
} from '../adapters/culture/news.ts';
import danubeAdapter, {
  classifyFloodDegree,
  parseDanubeStations,
  resetDanubeHistory,
  STATIONS as DANUBE_STATIONS,
} from '../adapters/env/danube.ts';
import airQualityAdapter, {
  dominantPollutant,
  parseAirQuality,
  resetAirQualityMemo,
  SITES as AIR_SITES,
} from '../adapters/env/air-quality.ts';
import alertsAdapter, { fastXmlTag, fastXmlTagAll, parseMeteoalarm } from '../adapters/env/alerts.ts';
import shmuAladinAdapter, {
  computeFeelsLikeC,
  parseAladinStation,
  resetAladinCache,
  STATIONS as ALADIN_STATIONS,
  windCardinal,
} from '../adapters/env/shmu-aladin.ts';
import radarAdapter, { BBOX as RADAR_BBOX, resetRadarMemo, selectRadarFrame } from '../adapters/env/radar.ts';
import danubeDischargeAdapter, {
  DISCHARGE_POINTS,
  parseDanubeDischarge,
} from '../adapters/env/ba-danube-discharge.ts';
import microclimateAdapter, {
  parseMicroclimate,
  resetMicroclimateMemo,
  ZONES as MICRO_ZONES,
} from '../adapters/env/ba-microclimate.ts';
import boroughCivicAdapter, {
  BOROUGH_FEEDS,
  classifyCivicNotice,
  parseBoroughCivicFeed,
} from '../adapters/civic/borough-notices.ts';

/** Minimal mock AdapterContext for exercising full adapter poll() lifecycles deterministically. */
function mockCtx(overrides: Partial<AdapterContext> = {}) {
  const state = {
    entities: [] as Entity[],
    events: [] as CityEvent[],
    envs: new Map<string, EnvReading>(),
    entityWrites: 0,
    eventWrites: 0,
    envWrites: 0,
  };
  const ctx: AdapterContext = {
    json: async () => ({}) as any,
    text: async () => '',
    buffer: async () => Buffer.alloc(0),
    setEntities: (l) => {
      state.entityWrites++;
      state.entities = l;
    },
    upsertEntities: (l) => {
      state.entityWrites++;
      state.entities.push(...l);
    },
    setEvents: (l) => {
      state.eventWrites++;
      state.events = l;
    },
    upsertEvents: (l) => {
      state.eventWrites++;
      state.events.push(...l);
    },
    env: (key, value, t = Date.now(), basis = 'observed') => {
      state.envWrites++;
      state.envs.set(key, { key, value, t, source: 'test', basis });
    },
    getEnv: (k) => state.envs.get(k),
    cacheGet: () => undefined,
    cacheSet: () => {},
    secret: () => undefined,
    alive: () => {},
    log: () => {},
    signal: new AbortController().signal,
    ...overrides,
  };
  return { ctx, state };
}

describe('L01 — news.ts parallel Promise.allSettled batching, XML decoding & cross-outlet dedup', () => {
  beforeEach(() => resetNewsBatchCache());

  it('decodes nested CDATA, hex, decimal, and named XML entities cleanly', () => {
    const raw = '<![CDATA[Bratislava &#x2013; rozpo&#x010D;et &bdquo;2027&ldquo; st&#250;pol o 12&nbsp;&euro;]]>';
    expect(decodeXmlEntities(raw)).toBe('Bratislava – rozpočet „2027“ stúpol o 12 €');
  });

  it('strips UTM and social tracking query parameters when canonicalizing RSS URLs', () => {
    expect(canonicalNewsUrl('<link>https://dennikn.sk/501234/clanok/?utm_source=rss&amp;fbclid=abc&amp;page=2#top</link>')).toBe(
      'https://dennikn.sk/501234/clanok/?page=2',
    );
  });

  it('deduplicates syndicated wire stories across Slovak outlets while keeping distinct headlines', () => {
    const t0 = Date.UTC(2026, 11, 17, 7, 0, 0);
    const events: CityEvent[] = [
      {
        id: 'teraz-sk:1',
        kind: 'news',
        source: 'teraz-sk',
        title: 'FOTO: Dopravný podnik Bratislava nakúpi dvadsať nových električiek pre linku do Petržalky',
        t: t0,
        severity: 0,
        basis: 'observed',
        url: 'https://www.teraz.sk/a',
        props: {},
      },
      {
        id: 'aktuality-sk:2',
        kind: 'news',
        source: 'aktuality-sk',
        title: 'Dopravný podnik Bratislava nakúpi dvadsať nových električiek pre linku do Petržalky',
        t: t0 + 15 * 60e3,
        severity: 0,
        basis: 'observed',
        url: 'https://www.aktuality.sk/b',
        props: {},
      },
      {
        id: 'dennikn-sk:3',
        kind: 'news',
        source: 'dennikn-sk',
        title: 'Slovenská národná galéria otvára novú zimnú výstavu moderného umenia',
        t: t0 + 10 * 60e3,
        severity: 0,
        basis: 'observed',
        url: 'https://dennikn.sk/c',
        props: {},
      },
    ];
    const deduped = dedupeNewsAcrossOutlets(events);
    expect(deduped).toHaveLength(2);
    expect(deduped.map((e) => e.source).sort()).toEqual(['dennikn-sk', 'teraz-sk']);
  });

  it('isolates a failing RSS feed via Promise.allSettled without stalling healthy feeds', async () => {
    const now = Date.UTC(2026, 11, 17, 8, 0, 0);
    const pub = 'Thu, 17 Dec 2026 07:30:00 GMT';
    let calls = 0;
    const batch = await pollNewsBatch(async (url) => {
      calls++;
      if (url.includes('aktuality')) throw new Error('HTTP 503 upstream timeout');
      return `<rss><channel><item><title>Nová električka v Ružinove (${new URL(url).hostname})</title><link>${url}/item-1?utm_source=rss</link><pubDate>${pub}</pubDate></item></channel></rss>`;
    }, now);

    expect(calls).toBe(4);
    expect(batch.errors.has('aktuality-sk')).toBe(true);
    expect(batch.byFeed.get('spectator-sk')).toHaveLength(1);
    expect(batch.byFeed.get('dennikn-sk')).toHaveLength(1);
    expect(batch.byFeed.get('teraz-sk')).toHaveLength(1);

    // Coalesced second call within window performs zero extra HTTP requests
    const cached = await pollNewsBatch(async () => {
      calls++;
      return '';
    }, now + 5000);
    expect(calls).toBe(4);
    expect(cached).toBe(batch);
    expect(Array.isArray(newsAdapters)).toBe(true);
    expect(newsAdapters).toHaveLength(4);
  });
});

describe('L02 — news.ts conservative Bratislava landmark & borough geo-tagging', () => {
  it('pins unambiguous single landmarks and single boroughs inside Bratislava bounds', () => {
    const castle = geoTagBratislavaHeadline('Výstava na Bratislavskom hrade potrvá do jari');
    expect(castle?.place).toBe('Bratislava Castle');
    expect(castle && inBounds(castle.lat, castle.lon)).toBe(true);

    // Landmark takes precedence over its parent borough when both appear in the same phrase
    const park = geoTagBratislavaHeadline('Obnova alejí v Sade Janka Kráľa v Petržalke');
    expect(park?.place).toBe('Sad Janka Kráľa');

    // Compound borough 'Devínska Nová Ves' (incl. Slovak rhythmic-law short -a/-u in nominative & accusative) must not double-match 'Devín'
    expect(geoTagBratislavaHeadline('Devínska Nová Ves má nový park')?.place).toBe('Devínska Nová Ves');
    expect(geoTagBratislavaHeadline('Nová električka predĺži trať cez Devínsku Novú Ves')?.place).toBe('Devínska Nová Ves');
    expect(geoTagBratislavaHeadline('Nová cyklolávka v Devínskej Novej Vsi je otvorená')?.place).toBe('Devínska Nová Ves');
    expect(geoTagBratislavaHeadline('Devínska Nová Ves a Devín posilnia protipovodňovú ochranu')).toBeUndefined();

    // Declined borough 'v Rači' matches, while lowercase verb 'pokračuje' / 'račia' does not
    expect(geoTagBratislavaHeadline('Vinobranie v Rači prilákalo tisíce ľudí')?.place).toBe('Rača');
    expect(geoTagBratislavaHeadline('Rokovanie vlády pokračuje aj zajtra ráno')).toBeUndefined();

    // Leading/trailing Slovak diacritics (Č, Ž, č) work cleanly with Unicode word boundaries
    expect(geoTagBratislavaHeadline('V obci Čunovo otvorili nové ekocentrum')?.place).toBe('Čunovo');
    expect(geoTagBratislavaHeadline('Železná studnička dostane nový altánok')?.place).toBe('Železná studnička');
    expect(geoTagBratislavaHeadline('Nová autobusová linka pre mestskú časť Lamač')?.place).toBe('Lamač');
    expect(geoTagBratislavaHeadline('Zápchy na Lamačská cesta komplikujú dopravu')).toBeUndefined();
    expect(geoTagBratislavaHeadline('Oprava vozovky na Lamačskej ceste potrvá týždeň')).toBeUndefined();
  });

  it('omits coordinates when multiple boroughs compete or story is national', () => {
    expect(geoTagBratislavaHeadline('Nová autobusová linka spojí Petržalku a Ružinov')).toBeUndefined();
    expect(geoTagBratislavaHeadline('Národná banka Slovenska zverejnila makroekonomickú prognózu')).toBeUndefined();

    const now = Date.UTC(2026, 11, 17, 8, 0, 0);
    const xml = `<rss><channel><item><title><![CDATA[Oprava lávky pod Mostom SNP sa začína]]></title><link>https://dennikn.sk/1</link><pubDate>Thu, 17 Dec 2026 07:00:00 GMT</pubDate></item></channel></rss>`;
    const parsed = parseNews(xml, 'dennikn-sk', 'Denník N', now);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].place).toBe('Most SNP');
    expect(parsed[0].lat).toBeCloseTo(48.1386, 3);
  });
});

describe('L03 — danube.ts 10-gauge network, flood degrees, stage rate-of-change & outlier guards', () => {
  beforeEach(() => resetDanubeHistory());

  it('polls 10 Bratislava hydrological gauges and computes cm/h rate and 1st–3rd flood degrees', () => {
    expect(DANUBE_STATIONS).toHaveLength(10);
    expect(classifyFloodDegree(420, 650, 750, 850)).toBe(0);
    expect(classifyFloodDegree(660, 650, 750, 850)).toBe(1);
    expect(classifyFloodDegree(780, 650, 750, 850)).toBe(2);
    expect(classifyFloodDegree(870, 650, 750, 850)).toBe(3);

    const tPrev = Date.UTC(2026, 11, 17, 5, 0, 0);
    const tNow = Date.UTC(2026, 11, 17, 7, 0, 0);
    const prev = new Map([['5140-sk', { cm: 644, t: tPrev }]]);

    const { entities, main } = parseDanubeStations(
      [
        {
          commonid: '5140-sk',
          latitude: 48.13971,
          longitude: 17.10819,
          defaultWarnValueCm: 650,
          defaultAlarmValueCm: 750,
          style: { state: 'rising' },
          data: [{ type: 'height in cm', value: 656, sourceDate: '17.12.2026T07:00:00+0000' }],
        },
        // Outlier spike (99999 cm) must be rejected
        {
          commonid: '5127-sk',
          latitude: 48.1733,
          longitude: 16.9773,
          data: [{ type: 'height in cm', value: 99999, sourceDate: '17.12.2026T07:00:00+0000' }],
        },
        // Stale reading (> 48h old) must be rejected when `now` is passed
        {
          commonid: '5150-sk',
          latitude: 48.12932,
          longitude: 17.15321,
          data: [{ type: 'height in cm', value: 172, sourceDate: '10.12.2026T07:00:00+0000' }],
        },
      ],
      tNow,
      prev,
    );

    expect(entities).toHaveLength(1);
    expect(main?.floodDegree).toBe(1);
    expect(main?.emergencyCm).toBe(850);
    expect(main?.rateCmPerHr).toBe(6);
    expect(entities[0].props.status).toContain('+6 cm/h');
    expect(entities[0].props.status).toContain('1st flood level');
    expect(danubeAdapter.id).toBe('danube-gauges');
  });

  it('preserves cm/h stage rate across consecutive polls when upstream sourceDate has not yet advanced', async () => {
    const mkPayload = (value: number, sourceDate: string) => ({
      payload: {
        stations: [
          {
            commonid: '5140-sk',
            latitude: 48.13971,
            longitude: 17.10819,
            defaultWarnValueCm: 650,
            defaultAlarmValueCm: 750,
            style: { state: 'rising' },
            data: [{ type: 'height in cm', value, sourceDate }],
          },
        ],
      },
    });

    const nowDate = new Date();
    const t2 = new Date(Math.floor(nowDate.getTime() / 60e3) * 60e3 - 10 * 60e3);
    const t1 = new Date(t2.getTime() - 30 * 60e3);
    const fmtPegel = (d: Date) => {
      const p = (n: number) => String(n).padStart(2, '0');
      return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}+0000`;
    };

    let currentPayload = mkPayload(350, fmtPegel(t1));
    const { ctx, state } = mockCtx({ json: async () => currentPayload as any });

    // Poll 1: baseline sample (350 cm at t1)
    await danubeAdapter.poll!(ctx);
    expect(state.entities[0].props.rateCmPerHr).toBeUndefined();

    // Poll 2: newer upstream sample (356 cm at t2 = t1 + 30 min -> +12 cm/h)
    currentPayload = mkPayload(356, fmtPegel(t2));
    await danubeAdapter.poll!(ctx);
    expect(state.entities[0].props.rateCmPerHr).toBe(12);
    expect((state.envs.get('river')?.value as any)?.rateCmPerHr).toBe(12);

    // Poll 3: identical payload (upstream sourceDate still t2) — rate must NOT flicker off!
    await danubeAdapter.poll!(ctx);
    expect(state.entities[0].props.rateCmPerHr).toBe(12);
    expect(state.entities[0].props.status).toContain('+12 cm/h');
    expect((state.envs.get('river')?.value as any)?.rateCmPerHr).toBe(12);
  });
});

describe('L04 — air-quality.ts 8-borough CAMS gas/aerosol/pollen telemetry & unchanged-hour skip', () => {
  beforeEach(() => resetAirQualityMemo());

  it('parses 8 boroughs, avoids null->0 coercion, attributes dominant pollutant, and skips unchanged hours', async () => {
    expect(AIR_SITES).toHaveLength(8);
    expect(dominantPollutant({ pm2_5: 32, pm10: 36, nitrogen_dioxide: 24, ozone: 10, sulphur_dioxide: 8 })).toBe('PM2.5');

    const payload = AIR_SITES.map((_, i) => ({
      current: {
        time: 1797490800,
        european_aqi: 48 + i,
        pm2_5: 29.4,
        pm10: 35.1,
        nitrogen_dioxide: 22.0,
        ozone: null, // must NOT become 0 µg/m³
        sulphur_dioxide: 14.2,
        carbon_monoxide: 310,
        dust: 4.5,
        aerosol_optical_depth: 0.22,
        uv_index: 0.4,
        alder_pollen: 12.5,
        birch_pollen: 3.0,
        grass_pollen: null,
      },
    }));

    const { entities, summary } = parseAirQuality(payload, 1797490900 * 1000);
    expect(entities).toHaveLength(8);
    expect(summary?.boroughs).toBe(8);
    expect(summary?.dominant).toBe('PM2.5');
    expect(summary?.pollenGrains).toBe(15.5);
    expect(summary?.dominantPollen).toBe('Alder');
    expect(summary?.o3).toBeUndefined();

    const rNames = (entities[0].props.readings as { name: string }[]).map((r) => r.name);
    expect(rNames).toContain('SO₂');
    expect(rNames).toContain('CO');
    expect(rNames).toContain('Dust');
    expect(rNames).toContain('Pollen');
    expect(rNames).not.toContain('O₃');

    const { ctx, state } = mockCtx({ json: async () => payload as any });
    await airQualityAdapter.poll!(ctx);
    expect(state.entityWrites).toBe(1);
    expect(state.envWrites).toBe(1);

    // Second poll within same hourly run skips redundant store writes
    await airQualityAdapter.poll!(ctx);
    expect(state.entityWrites).toBe(1);
    expect(state.envWrites).toBe(1);
  });
});

describe('L05 — alerts.ts zero-backtracking CAP 1.2 scanner, bilingual dedup & district placement', () => {
  it('avoids tag-prefix collisions, deduplicates SK/EN cap:identifier pairs, drops expired alerts, and scans 200 entries under 30ms', () => {
    expect(fastXmlTag('<valueName>EMMA_ID</valueName><value>SK106</value>', 'value')).toBe('SK106');
    expect(fastXmlTagAll('<cap:geocode><value>SK101</value><value>SK106</value></cap:geocode>', 'value')).toEqual([
      'SK101',
      'SK106',
    ]);

    const now = Date.UTC(2026, 11, 17, 8, 0, 0);
    const nonBaEntry = `<entry><cap:status>Actual</cap:status><cap:message_type>Alert</cap:message_type><cap:areaDesc>Poprad</cap:areaDesc><cap:geocode><valueName>EMMA_ID</valueName><value>SK706</value></cap:geocode><cap:event>Severe wind</cap:event><cap:expires>2026-12-18T00:00:00Z</cap:expires></entry>`;

    const feed = `<feed>
      ${nonBaEntry.repeat(195)}
      <entry>
        <id>https://feeds.meteoalarm.org/w/1?index_info=0&amp;index_area=0</id>
        <cap:identifier>2.49.0.0.703.0.SK.1</cap:identifier>
        <cap:status>Actual</cap:status>
        <cap:message_type>Alert</cap:message_type>
        <cap:areaDesc>Malacky</cap:areaDesc>
        <cap:geocode><valueName>EMMA_ID</valueName><value>SK106</value></cap:geocode>
        <cap:event>Búrky</cap:event>
        <cap:severity>Severe</cap:severity>
        <cap:sent>2026-12-17T06:00:00Z</cap:sent>
        <cap:onset>2026-12-17T14:00:00Z</cap:onset>
        <cap:expires>2026-12-18T06:00:00Z</cap:expires>
      </entry>
      <entry>
        <id>https://feeds.meteoalarm.org/w/1?index_info=1&amp;index_area=0</id>
        <cap:identifier>2.49.0.0.703.0.SK.1</cap:identifier>
        <cap:status>Actual</cap:status>
        <cap:message_type>Alert</cap:message_type>
        <cap:areaDesc>Malacky</cap:areaDesc>
        <cap:geocode><valueName>EMMA_ID</valueName><value>SK106</value></cap:geocode>
        <cap:event>Severe thunderstorm warning</cap:event>
        <cap:severity>Severe</cap:severity>
        <cap:sent>2026-12-17T06:00:00Z</cap:sent>
        <cap:onset>2026-12-17T14:00:00Z</cap:onset>
        <cap:expires>2026-12-18T06:00:00Z</cap:expires>
      </entry>
      <entry>
        <id>urn:expired</id>
        <cap:status>Actual</cap:status>
        <cap:areaDesc>Bratislava</cap:areaDesc>
        <cap:event>Expired fog warning</cap:event>
        <cap:expires>2026-12-17T08:00:00Z</cap:expires>
      </entry>
    </feed>`;

    const t0 = performance.now();
    const out = parseMeteoalarm(feed, now);
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(40);
    expect(out).toHaveLength(1);
    expect(out[0].title).toBe('Severe thunderstorm warning (Malacky)');
    expect(out[0].kind).toBe('lightning');
    expect(out[0].severity).toBe(2);
    expect(out[0].props.active).toBe(false);
    expect(out[0].props.emmaId).toBe('SK106');
    expect(inBounds(out[0].lat!, out[0].lon!)).toBe(true);
    expect(alertsAdapter.id).toBe('meteoalarm-sk');
  });
});

describe('L06 — shmu-aladin.ts schema validation, wind-chill feels-like & partial-station fallback', () => {
  beforeEach(() => resetAladinCache());

  it('computes WMO wind-chill, validates physical bounds, and preserves cached stations on transient 429s', async () => {
    expect(windCardinal(99.5)).toBe('E');
    expect(computeFeelsLikeC(2.4, 3.2)).toBeLessThan(0.5);

    // Physical outlier (-120 °C) rejected
    expect(parseAladinStation({ current: { main: { temp: -120 } } }, ALADIN_STATIONS[0])).toBeUndefined();

    const mkStationPayload = (temp: number) => ({
      current: {
        dt: 1797490800,
        main: { temp, pressure: 1023.5 },
        wind: { speed: 4.2, gust: 8.1, deg: 315 },
        clouds: { all: 85, low: 60 },
        snow: { '1h': 0.8 },
        weather: [{ description: 'light snow' }],
      },
      city: { elevation: 285 },
      meta: { model: 'ALADIN SHMU/SK 4.5km 87L', runtime: '2026-12-17T00:00:00Z' },
    });

    let failKoliba = false;
    const { ctx, state } = mockCtx({
      json: async (url) => {
        if (failKoliba && url.includes('31176')) throw new Error('HTTP 429 rate limit exceeded');
        return mkStationPayload(1.5) as any;
      },
    });

    await shmuAladinAdapter.poll!(ctx);
    expect(state.entities).toHaveLength(4);
    expect(state.entities[0].props.windDir).toBe('NW');
    expect(state.entities[0].alt).toBe(285);

    // Simulate transient 429 on Koliba during next poll: all 4 stations remain on map via fallback
    failKoliba = true;
    await shmuAladinAdapter.poll!(ctx);
    expect(state.entities).toHaveLength(4);
    const koliba = state.entities.find((e) => e.id === 'shmu-aladin:31176')!;
    expect(koliba.props.staleFallback).toBe(true);
  });
});

describe('L07 — radar.ts frame memoization, host/path sanitization & Web Mercator tile bounds', () => {
  beforeEach(() => resetRadarMemo());

  it('covers all of Bratislava BOUNDS, rejects untrusted hosts/paths, and memoizes unchanged radar frames', async () => {
    expect(RADAR_BBOX.west).toBeLessThanOrEqual(BOUNDS.west);
    expect(RADAR_BBOX.east).toBeGreaterThanOrEqual(BOUNDS.east);
    expect(RADAR_BBOX.south).toBeLessThanOrEqual(BOUNDS.south);
    expect(RADAR_BBOX.north).toBeGreaterThanOrEqual(BOUNDS.north);

    const nowSec = 1797490800;
    const payload = {
      host: 'https://evil.example.com', // must fall back to tilecache.rainviewer.com
      radar: {
        past: [
          { time: nowSec - 600, path: '/v2/radar/older' },
          { time: nowSec, path: '/v2/radar/latest_ok' },
          { time: nowSec + 60, path: '/v2/radar/../traversal' }, // unsafe path rejected
        ],
        nowcast: [{ time: nowSec + 600, path: '/v2/radar/nowcast_10m' }],
      },
    };

    const selected = selectRadarFrame(payload, nowSec * 1000);
    expect(selected?.host).toBe('https://tilecache.rainviewer.com');
    expect(selected?.path).toBe('/v2/radar/latest_ok');
    expect(selected?.nowcastUrl).toContain('/v2/radar/nowcast_10m/256/8/140/88/2/1_1.png');

    const { ctx, state } = mockCtx({
      json: async () => ({
        host: 'https://tilecache.rainviewer.com',
        radar: { past: [{ time: Math.floor(Date.now() / 1000) - 120, path: '/v2/radar/frameA' }] },
      }) as any,
    });

    await radarAdapter.poll!(ctx);
    expect(state.envWrites).toBe(1);

    // Next 5-minute poll seeing identical 10-minute radar timestamp skips redundant env write
    await radarAdapter.poll!(ctx);
    expect(state.envWrites).toBe(1);
  });
});

describe('L08 — ba-danube-discharge.ts Copernicus GloFAS v4 Danube & Morava river discharge', () => {
  it('parses Danube and Morava discharge, seasonal median percentage, and 5-day forecast peak', async () => {
    const now = 1797465600 * 1000;
    const mkDaily = (q: number, med: number, peak: number) => ({
      daily: {
        time: [1797379200, 1797465600, 1797552000, 1797638400],
        river_discharge: [q * 0.95, q, q * 1.06, q * 1.02],
        river_discharge_median: [med, med, med, med],
        river_discharge_max: [q, q * 1.02, peak, peak * 0.98],
        river_discharge_p75: [med * 1.2, med * 1.2, med * 1.2, med * 1.2],
      },
    });

    const raw = [
      mkDaily(2196.8, 2201.9, 2450.0),
      mkDaily(2166.7, 2171.7, 2410.0),
      mkDaily(2237.7, 2237.7, 2490.0),
      mkDaily(95.6, 95.6, 112.0),
    ];

    const { entities, summary } = parseDanubeDischarge(raw, now);
    expect(entities).toHaveLength(DISCHARGE_POINTS.length);
    for (const e of entities) {
      expect(e.kind).toBe('gauge');
      expect(inBounds(e.lat, e.lon)).toBe(true);
    }
    expect(summary?.dischargeM3s).toBeCloseTo(2196.8, 1);
    expect(summary?.moravaM3s).toBeCloseTo(95.6, 1);
    expect(summary?.peak5dM3s).toBeCloseTo(2450.0, 1);
    expect(summary?.pctOfMedian).toBe(100);
    expect(summary?.trend).toBe('rising');

    const { ctx, state } = mockCtx({ json: async () => raw as any });
    await danubeDischargeAdapter.poll!(ctx);
    expect(state.entities).toHaveLength(4);
    expect(state.envs.get('danubeDischarge')?.value).toMatchObject({ dischargeM3s: 2196.8, moravaM3s: 95.6 });
  });
});

describe('L09 — ba-microclimate.ts Bratislava 6-zone elevation/floodplain soil & urban heat telemetry', () => {
  beforeEach(() => resetMicroclimateMemo());

  it('computes urban-vs-Carpathian heat delta, soil moisture states, and memoizes 15-min runs', async () => {
    const raw = MICRO_ZONES.map((z) => ({
      elevation: z.id === 'kamzik-forest' ? 411 : 134,
      current: {
        time: 1797490800,
        temperature_2m: z.id === 'kamzik-forest' ? 0.3 : z.id === 'old-town-core' ? 2.8 : 2.1,
        apparent_temperature: z.id === 'kamzik-forest' ? -3.9 : 0.4,
        relative_humidity_2m: 92,
        shortwave_radiation: 65,
        direct_radiation: 20,
        soil_temperature_0cm: 1.4,
        soil_moisture_0_to_1cm: 0.31,
        vapour_pressure_deficit: 0.08,
      },
    }));

    const { entities, summary } = parseMicroclimate(raw, 1797490900 * 1000);
    expect(entities).toHaveLength(6);
    for (const e of entities) {
      expect(e.kind).toBe('sensor');
      expect(inBounds(e.lat, e.lon)).toBe(true);
    }
    expect(summary?.urbanHeatDeltaC).toBeCloseTo(2.5, 2);
    expect(summary?.meanSoilMoisture).toBeCloseTo(0.31, 2);

    const { ctx, state } = mockCtx({ json: async () => raw as any });
    await microclimateAdapter.poll!(ctx);
    expect(state.entityWrites).toBe(1);
    await microclimateAdapter.poll!(ctx);
    expect(state.entityWrites).toBe(1);
  });
});

describe('L10 — civic/borough-notices.ts Bratislava municipal borough announcements & GDPR filtering', () => {
  it('filters personal mail/residency notices, strips filing numbers, redacts PII, and geo-pins to borough offices', async () => {
    expect(BOROUGH_FEEDS).toHaveLength(6);
    expect(classifyCivicNotice('Vianočné trhy na námestí').kind).toBe('market');
    expect(classifyCivicNotice('Zasadnutie Miestneho zastupiteľstva').category).toBe('council');

    const now = Date.UTC(2026, 11, 17, 8, 0, 0);
    const petrzalka = BOROUGH_FEEDS.find((b) => b.slug === 'petrzalka')!;
    const xml = `<rss><channel>
      <item>
        <title>Oznámenie o uložení listovej zásielky &#8211; Ján Novák</title>
        <link>https://www.petrzalka.sk/1</link>
        <pubDate>Wed, 16 Dec 2026 12:00:00 +0000</pubDate>
      </item>
      <item>
        <title>Oznámenie o zrušení záznamu trvalého pobytu</title>
        <link>https://www.petrzalka.sk/2</link>
        <pubDate>Wed, 16 Dec 2026 12:10:00 +0000</pubDate>
      </item>
      <item>
        <title>Rozhodnutie</title>
        <link>https://www.petrzalka.sk/3</link>
        <pubDate>Wed, 16 Dec 2026 12:20:00 +0000</pubDate>
      </item>
      <item>
        <title>7090/2026/SÚ/Sz-upov. Verejné prerokovanie: Obnova parku a výsadba drevín (kontakt info@petrzalka.sk)</title>
        <link>https://www.petrzalka.sk/park-2026/?utm_source=rss</link>
        <pubDate>Wed, 16 Dec 2026 14:00:00 +0000</pubDate>
      </item>
    </channel></rss>`;

    const ev = parseBoroughCivicFeed(xml, petrzalka, now);
    expect(ev).toHaveLength(1);
    expect(ev[0].title).toBe('Verejné prerokovanie: Obnova parku a výsadba drevín (kontakt [email])');
    expect(ev[0].place).toBe('Petržalka');
    expect(inBounds(ev[0].lat!, ev[0].lon!)).toBe(true);
    expect(ev[0].props.civicCategory).toBe('environment');

    const { ctx, state } = mockCtx({
      text: async (url) => {
        if (url.includes('karlovaves')) throw new Error('timeout');
        return xml;
      },
    });
    await boroughCivicAdapter.poll!(ctx);
    expect(state.events.length).toBe(5); // 5 reachable boroughs × 1 valid civic item each
  });
});
