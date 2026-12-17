import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../../../server/src/core/load.ts';
import { venueList } from '../../../server/src/adapters/culture/_venues.ts';
import type { AdapterContext } from '../../../server/src/core/adapter.ts';
import type { Ctx } from '../../../server/src/intel/engine.ts';
import type { CityEvent, Entity } from '../../../shared/model.ts';

import whitebikesAdapter, {
  cleanStandName,
  INFO_TTL_MS,
  parseStationInformation,
  parseWhiteBikes,
  resetWhiteBikesCache,
} from '../adapters/transit/whitebikes.ts';

import slovnaftAdapter, {
  cleanSlovakStationName,
  parseCityBikesTs,
  parseStations,
  STALE_DOCK_MS,
} from '../adapters/transit/slovnaft-bajk.ts';

import nextbikeAdapter, {
  NEXTBIKE_INFO_TTL_MS,
  parseElectricVehicleTypes,
  parseNextbikeInfo,
  parseNextbikeStations,
  rentUri,
  resetNextbikeCache,
} from '../adapters/transit/ba-nextbike.ts';

import mobilityCountersAdapter, {
  formatArcgisUtcTimestamp,
  mergeMobilityCounters,
  normalizeCounterLabel,
} from '../adapters/roads/ba-mobility-counters.ts';

import streetWorksAdapter, {
  extractPanoramaCoords,
  parseBarrierFreeWorks,
  parsePaasEvFeatures,
  summarizeWorkScope,
} from '../adapters/roads/ba-street-works.ts';

import culturalEventsAdapter, {
  classifyBratislavaEvent,
  parseBratislavaCulturalEvents,
  titleDedupKey,
} from '../adapters/culture/events-bratislava.ts';

import { getStandingSize, MAX_STANDING, resetStandingLines, RULES, whenChanged } from '../rules.ts';

function mockAdapterCtx(jsonHandler: (url: string, opts?: any) => Promise<any>) {
  let entities: Entity[] = [];
  let events: CityEvent[] = [];
  const envs = new Map<string, unknown>();
  const cache = new Map<string, unknown>();
  const logs: string[] = [];

  const ctx: AdapterContext = {
    json: jsonHandler,
    text: async (u) => String(await jsonHandler(u)),
    buffer: async () => Buffer.alloc(0),
    setEntities: (list) => { entities = list; },
    upsertEntities: (list) => { entities.push(...list); },
    setEvents: (list) => { events = list; },
    upsertEvents: (list) => { events.push(...list); },
    env: (k, v) => { envs.set(k, v); },
    getEnv: () => undefined,
    cacheGet: <T = any>(k: string) => cache.get(k) as T | undefined,
    cacheSet: (k, v) => { cache.set(k, v); },
    secret: () => undefined,
    alive: () => {},
    log: (m) => { logs.push(m); },
    signal: new AbortController().signal,
  };

  return { ctx, getEntities: () => entities, getEvents: () => events, envs, cache, logs };
}

function mockRuleCtx(opts: {
  now?: number;
  entities?: Entity[];
  events?: CityEvent[];
  envs?: Record<string, any>;
  baseline?: Ctx['baseline'];
}) {
  const emitted: any[] = [];
  const entityCalls: string[][] = [];
  const allEntities = opts.entities ?? [];
  const allEvents = opts.events ?? [];
  const now = opts.now ?? Date.UTC(2026, 11, 17, 8, 0, 0);

  const ctx: Ctx = {
    now,
    store: {} as any,
    env: (k) => opts.envs?.[k],
    entities: (...kinds) => {
      entityCalls.push(kinds);
      return allEntities.filter((e) => kinds.includes(e.kind));
    },
    events: (...kinds) => allEvents.filter((e) => kinds.includes(e.kind)),
    baseline: opts.baseline ?? (() => ({ mean: 5, sd: 1, n: 10 })),
    seenBefore: () => false,
    emit: (o) => emitted.push(o),
  };

  return { ctx, emitted, entityCalls };
}

describe('L11: WhiteBikes GBFS 1h station_information cache, fallback & open-stand handling', () => {
  it('normalizes ALL-CAPS Slovak stand names while preserving acronyms and mixed case', () => {
    expect(cleanStandName('ALSTROVA')).toBe('Alstrova');
    expect(cleanStandName('NÁM. SNP')).toBe('Nám. SNP');
    expect(cleanStandName('SAV PATRÓNKA')).toBe('SAV Patrónka');
    expect(cleanStandName('NÁMESTIE PRI ZIMNOM ŠTADIÓNE')).toBe('Námestie pri Zimnom Štadióne');
    expect(cleanStandName('Hlavná stanica')).toBe('Hlavná stanica');
  });

  it('handles open-capacity stands, bounds validation, and rental/return status states', () => {
    const info = parseStationInformation([
      { station_id: '153', name: 'ALSTROVA', lat: 48.21168, lon: 17.14729 },
      { station_id: '154', name: 'SAV PATRÓNKA', lat: 48.1705, lon: 17.0715, capacity: 10 },
      { station_id: '999', name: 'VIENNA OUT', lat: 48.2082, lon: 16.3738 },
    ]);
    expect(info).toHaveLength(2);

    const now = 1797491628000;
    const statusMap = new Map<string, any>([
      ['153', { station_id: '153', num_bikes_available: 11, num_docks_available: null, is_installed: true, is_renting: true, is_returning: true, last_reported: 1797491600 }],
      ['154', { station_id: '154', num_bikes_available: 4, num_docks_available: 6, is_installed: true, is_renting: 1, is_returning: 0, last_reported: 1797491600 }],
    ]);

    const out = parseWhiteBikes(info, statusMap, now, now);
    expect(out).toHaveLength(2);
    expect(out[0].label).toBe('WhiteBikes · Alstrova');
    expect(out[0].props.openStand).toBe(true);
    expect(out[0].props.docks).toBeUndefined();
    expect(out[0].props.capacity).toBe(11);

    expect(out[1].label).toBe('WhiteBikes · SAV Patrónka');
    expect(out[1].props.openStand).toBeUndefined();
    expect(out[1].props.docks).toBe(6);
    expect(out[1].props.status).toBe('Rentals only');
  });

  it('caches station_information for 6 hours and falls back to cached metadata on transient refresh error', async () => {
    resetWhiteBikesCache();
    expect(INFO_TTL_MS).toBe(6 * 3600e3);

    let infoCalls = 0;
    let statusCalls = 0;
    let failInfo = false;
    let fakeNow = 1_797_490_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    try {
      const h = mockAdapterCtx(async (url) => {
        if (url.endsWith('/station_information.json')) {
          infoCalls++;
          if (failInfo) throw new Error('HTTP 503 whitebikes.info');
          return { data: { stations: [{ station_id: '1', name: 'HLAVNÉ NÁMESTIE', lat: 48.1434, lon: 17.1082 }] } };
        }
        statusCalls++;
        return {
          last_updated: Math.floor(fakeNow / 1000),
          data: { stations: [{ station_id: '1', num_bikes_available: statusCalls + 1, num_docks_available: null, is_renting: 1, is_returning: 1 }] },
        };
      });

      await whitebikesAdapter.poll!(h.ctx);
      expect(infoCalls).toBe(1);
      expect(statusCalls).toBe(1);
      expect(h.getEntities()[0].props.bikes).toBe(2);

      // 60s later: within 1-hour TTL -> must NOT re-fetch station_information.json
      fakeNow += 60e3;
      await whitebikesAdapter.poll!(h.ctx);
      expect(infoCalls).toBe(1);
      expect(statusCalls).toBe(2);
      expect(h.getEntities()[0].props.bikes).toBe(3);

      // Past 1-hour TTL with transient 503 on station_information.json -> falls back to cached stand!
      fakeNow += INFO_TTL_MS + 1000;
      failInfo = true;
      await whitebikesAdapter.poll!(h.ctx);
      expect(infoCalls).toBe(2);
      expect(statusCalls).toBe(3);
      expect(h.getEntities()[0].props.bikes).toBe(4);
      expect(h.logs.some((l) => /keeping 1 cached stands/.test(l))).toBe(true);
    } finally {
      nowSpy.mockRestore();
      resetWhiteBikesCache();
    }
  });
});

describe('L12: Slovnaft BAjk CityBikes v2 hardening (e-bike clamping, stale ghost filtering, UTF-8 naming)', () => {
  it('cleans numeric dock prefixes, HTML entities and ALL-CAPS Slovak labels', () => {
    expect(cleanSlovakStationName('014 - Šafárikovo námestie')).toBe('Šafárikovo námestie');
    expect(cleanSlovakStationName('NÁM. SNP &amp; TRŽNICA')).toBe('Nám. SNP & Tržnica');
    expect(parseCityBikesTs('2026-12-17T07:13:29.143882+00:00Z')).toBe(Date.parse('2026-12-17T07:13:29.143882Z'));
    expect(parseCityBikesTs('2026-12-17T07:13:29+0000')).toBe(Date.parse('2026-12-17T07:13:29Z'));
  });

  it('filters >72h stale ghost docks, clamps ebikes <= bikes, computes classicBikes, and deduplicates UIDs', () => {
    const now = Date.parse('2026-12-17T08:00:00Z');
    const staleTs = new Date(now - STALE_DOCK_MS - 3600e3).toISOString();
    const freshTs = '2026-12-17T07:59:10+00:00Z';
    const olderDupTs = '2026-12-17T07:50:00+00:00Z';

    const out = parseStations(
      [
        {
          id: 'fresh-1',
          name: '007 - Námestie slobody',
          latitude: 48.1511,
          longitude: 17.1118,
          timestamp: freshTs,
          free_bikes: 4,
          empty_slots: 10,
          extra: { uid: '7', ebikes: 9, slots: 16, online: true }, // inconsistent ebikes > free_bikes
        },
        {
          id: 'dup-older',
          name: '007 - Námestie slobody OLD',
          latitude: 48.1511,
          longitude: 17.1118,
          timestamp: olderDupTs,
          free_bikes: 1,
          empty_slots: 13,
          extra: { uid: '7', ebikes: 0, online: true },
        },
        {
          id: 'ghost',
          name: 'Retired Summer Dock',
          latitude: 48.1404,
          longitude: 17.1225,
          timestamp: staleTs,
          free_bikes: 6,
          empty_slots: 4,
          extra: { uid: '999', online: true },
        },
        {
          id: 'offline-fresh',
          name: 'Eurovea',
          latitude: 48.1404,
          longitude: 17.1225,
          timestamp: freshTs,
          free_bikes: 2,
          empty_slots: 8,
          extra: { uid: '22', normal_bikes: 1, online: false },
        },
      ],
      now,
    );

    expect(out).toHaveLength(2);
    const s7 = out.find((e) => e.id === 'slovnaft-bajk:7')!;
    expect(s7.label).toBe('Námestie slobody');
    expect(s7.props.bikes).toBe(4);
    expect(s7.props.ebikes).toBe(4);
    expect(s7.props.classicBikes).toBe(0);
    expect(s7.props.capacity).toBe(16);

    const s22 = out.find((e) => e.id === 'slovnaft-bajk:22')!;
    expect(s22.props.ebikes).toBe(1);
    expect(s22.props.classicBikes).toBe(1);
    expect(s22.props.status).toBe('Out of service');
  });

  it('publishes aggregated fleet counts to bikeshare env on poll', async () => {
    const now = Date.now();
    const h = mockAdapterCtx(async () => ({
      network: {
        stations: [
          { id: 'a', name: 'Eurovea', latitude: 48.1404, longitude: 17.1225, timestamp: new Date(now - 30e3).toISOString(), free_bikes: 5, empty_slots: 7, extra: { uid: '1', ebikes: 2 } },
        ],
      },
    }));
    await slovnaftAdapter.poll!(h.ctx);
    expect(h.envs.get('bikeshare')).toEqual({ mapped: 1, listed: 1, bikes: 5, ebikes: 2, classicBikes: 3, docks: 7 });
  });
});

describe('L13: nextbike Bratislava GBFS 2.3 zero-key adapter (ba-nextbike)', () => {
  it('validates HTTPS rental URIs, classifies electric vehicle_types, and caches metadata with fallback', async () => {
    resetNextbikeCache();
    expect(NEXTBIKE_INFO_TTL_MS).toBe(3600e3);
    expect(rentUri({ web: 'https://nxtb.it/p/622290687' })).toBe('https://nxtb.it/p/622290687');
    expect(rentUri({ web: 'http://insecure.example/1', ios: 'javascript:alert(1)' })).toBeUndefined();

    const eTypes = parseElectricVehicleTypes([
      { vehicle_type_id: '434', propulsion_type: 'human' },
      { vehicle_type_id: '501', propulsion_type: 'electric_assist' },
    ]);
    expect([...eTypes]).toEqual(['501']);

    const meta = parseNextbikeInfo([
      {
        station_id: '622290687',
        name: 'TESCO Express Martinčekova',
        lat: 48.148543,
        lon: 17.144699,
        is_virtual_station: true,
        rental_uris: { web: 'https://nxtb.it/p/622290687' },
      },
      { station_id: 'out', name: 'Trnava', lat: 48.3774, lon: 17.5872 },
    ]);
    expect(meta).toHaveLength(1);

    const entities = parseNextbikeStations(
      meta,
      [{
        station_id: '622290687',
        num_bikes_available: 5,
        vehicle_types_available: [{ vehicle_type_id: '434', count: 3 }, { vehicle_type_id: '501', count: 2 }],
        num_docks_available: 0,
        is_installed: true,
        is_renting: true,
        is_returning: true,
        last_reported: 1797491653,
      }],
      eTypes,
      1797491653000,
      1797491660000,
    );
    expect(entities).toHaveLength(1);
    expect(entities[0].id).toBe('ba-nextbike:622290687');
    expect(entities[0].props.bikes).toBe(5);
    expect(entities[0].props.ebikes).toBe(2);
    expect(entities[0].props.classicBikes).toBe(3);
    expect(entities[0].props.virtualStation).toBe(true);
    expect(entities[0].props.rent).toBe('https://nxtb.it/p/622290687');

    // End-to-end poll caching test
    let metaFetches = 0;
    const h = mockAdapterCtx(async (url) => {
      if (url.endsWith('/station_information.json')) {
        metaFetches++;
        return { data: { stations: [{ station_id: '10', name: 'Stavebná fakulta STU', lat: 48.151786, lon: 17.116184 }] } };
      }
      if (url.endsWith('/vehicle_types.json')) {
        return { data: { vehicle_types: [{ vehicle_type_id: '434', propulsion_type: 'human' }] } };
      }
      return { last_updated: 1797491653, data: { stations: [{ station_id: '10', num_bikes_available: 3, is_renting: true, is_returning: true }] } };
    });

    await nextbikeAdapter.poll!(h.ctx);
    await nextbikeAdapter.poll!(h.ctx);
    expect(metaFetches).toBe(1);
    expect(h.getEntities()).toHaveLength(1);
    resetNextbikeCache();
  });
});

describe('L14: Bratislava Multimodal Mobility Counters adapter (ba-mobility-counters)', () => {
  it('merges 24h cyclist, pedestrian and vehicle ArcGIS statistics and memoizes unchanged timestamps', async () => {
    expect(formatArcgisUtcTimestamp(Date.UTC(2026, 11, 15, 23, 0, 0))).toBe('2026-12-15 23:00:00');
    expect(normalizeCounterLabel('#1 - Starý Most')).toEqual({ slug: '1-stary-most', name: 'Starý Most' });

    const latestTs = Date.UTC(2026, 11, 15, 23, 0, 0);
    const { entities, summary } = mergeMobilityCounters(
      {
        cyclists: [{ NAZOV: '#1 - Starý Most', ZEMEPISNA_SIRKA: 48.110442, ZEMEPISNA_DLZKA: 17.127512, sum_do: 420, sum_z: 380, last_t: latestTs }],
        pedestrians: [{ NAZOV: '#1 - Starý Most', ZEMEPISNA_SIRKA: 48.110442, ZEMEPISNA_DLZKA: 17.127512, sum_do: 1500, sum_z: 1400, last_t: latestTs }],
        vehicles: [{ NAZOV: '#10 - Dunajská', ZEMEPISNA_SIRKA: 48.144847, ZEMEPISNA_DLZKA: 17.116058, sum_do: 2142, sum_z: 258, last_t: latestTs }],
      },
      latestTs,
    );

    expect(entities).toHaveLength(2);
    expect(summary).toEqual({ counters: 2, cyclists24h: 800, pedestrians24h: 2900, vehicles24h: 2400, latestTs });
    const bridge = entities.find((e) => e.id === 'ba-mobility-counters:1-stary-most')!;
    expect(bridge.props.status).toContain('800 bikes');
    expect(bridge.props.status).toContain('2,900 pedestrians');

    let groupQueries = 0;
    let rowCount = 500;
    const h = mockAdapterCtx(async (url) => {
      if (url.includes('max_t')) return { features: [{ attributes: { max_t: latestTs, row_cnt: rowCount } }] };
      groupQueries++;
      return {
        features: [{ attributes: { NAZOV: '#1 - Starý Most', ZEMEPISNA_SIRKA: 48.110442, ZEMEPISNA_DLZKA: 17.127512, sum_do: 50, sum_z: 40, last_t: latestTs } }],
      };
    });

    await mobilityCountersAdapter.poll!(h.ctx);
    expect(groupQueries).toBe(3);
    // Second poll with identical max_t AND row_cnt serves directly from cache
    await mobilityCountersAdapter.poll!(h.ctx);
    expect(groupQueries).toBe(3);
    // Staggered IoT counter upload in the same hour increases row_cnt -> re-aggregates instead of dropping late uploads
    rowCount = 512;
    await mobilityCountersAdapter.poll!(h.ctx);
    expect(groupQueries).toBe(6);
    expect(h.getEntities()).toHaveLength(1);
  });
});

describe('L15: Bratislava Barrier-Free Street Works & PAAS EV Hubs adapter (ba-street-works)', () => {
  it('extracts panorama coordinates, redacts PII, parses PAAS EV chargers, and degrades gracefully on single-service failure', async () => {
    expect(extractPanoramaCoords('https://www.google.sk/maps/@48.1655254,17.1263375,3a,75y/data=!3m1')).toEqual([48.1655254, 17.1263375]);
    expect(extractPanoramaCoords('https://www.google.sk/maps/@48.7164,21.2611,3a')).toBeUndefined(); // Košice out of bounds
    expect(summarizeWorkScope('nový chodník, debarierizácia, iba výstražné prvky')).toBe('New barrier-free sidewalk & crossing');

    const now = Date.UTC(2026, 11, 17, 8, 0, 0);
      const activePaas = parsePaasEvFeatures(
      [
        {
          attributes: { FID: 1, Lokalita: 'Garážový dom Nám. M. Benku', Vlastnik_n: 'PAAS', Aktualny_s: 'V prevádzke', Pocet_nabi: '2', Typ_nabija: 'Wallbox', Typ_nabi_1: 'Type 2 konektor' },
          geometry: { x: 17.122355, y: 48.153205 },
        },
        {
          attributes: { FID: 4, Lokalita: 'P+R Janíkov Dvor', Vlastnik_n: 'PAAS', Aktualny_s: 'V príprave', Pocet_nabi: '12', Typ_nabija: 'Nabíjací stĺpik', Typ_nabi_1: 'Type 2' },
          geometry: { x: 17.112758, y: 48.094423 },
        },
      ],
      now,
    );
    // Planned ('V príprave') PAAS chargers are skipped by default so unbuilt sites do not appear as active EV chargers
    expect(activePaas).toHaveLength(1);
    expect(activePaas[0].props.ports).toBe(2);
    expect(activePaas[0].props.plugs).toBe('Type 2');
    expect(activePaas[0].props.status).toBe('In service');
    expect(parsePaasEvFeatures([{ attributes: { FID: 4, Lokalita: 'P+R Janíkov Dvor', Aktualny_s: 'V príprave' }, geometry: { x: 17.112758, y: 48.094423 } }], now, true)[0].props.status).toBe('Planned (PAAS)');

    const works = parseBarrierFreeWorks(
      [
        {
          OBJECTID: '782',
          ULICA: 'Drieňová',
          MESTSKA_CAST: 'Bratislava-Ružinov',
          LOKALIZACIA: 'križovatka Drieňová - Svidnícka, kontakt jan.novak@bratislava.sk',
          TYP_PRACE: 'nový chodník, debarierizácia',
          ROK_OPRAVY: '2025',
          OPRAVU_REALIZOVAL: 'SSÚC',
          STREET_VIEW: 'https://www.google.sk/maps/@48.160512,17.1526472,3a,74y',
        },
        {
          // Opposite curb ramp at identical 5-decimal intersection coordinates -> merged into 1 pin with ramps: 2
          OBJECTID: '783',
          ULICA: 'Drieňová',
          MESTSKA_CAST: 'Bratislava-Ružinov',
          LOKALIZACIA: 'križovatka Drieňová - Svidnícka (druhá strana)',
          TYP_PRACE: 'nový chodník, debarierizácia',
          ROK_OPRAVY: '2025',
          OPRAVU_REALIZOVAL: 'SSÚC',
          STREET_VIEW: 'https://www.google.sk/maps/@48.1605122,17.1526474,3a,74y',
        },
      ],
      now,
    );
    expect(works).toHaveLength(1);
    expect(works[0].kind).toBe('public-works');
    expect(works[0].place).toBe('Ružinov');
    expect(works[0].t).toBe(Date.UTC(2025, 0, 1, 0, 0, 0));
    expect(works[0].title).toContain('(2025)');
    expect(works[0].detail).toContain('completed 2025');
    expect(works[0].detail).toContain('[email]');
    expect(works[0].detail).not.toContain('jan.novak@bratislava.sk');
    expect(works[0].props.ramps).toBe(2);

    // Poll partial-failure resilience: street-works FeatureServer fails, PAAS EV still succeeds
    const h = mockAdapterCtx(async (url) => {
      if (url.includes('Debarieriz')) throw new Error('HTTP 503');
      return {
        features: [{
          attributes: { FID: 1, Lokalita: 'Garážový dom Nám. M. Benku', Vlastnik_n: 'PAAS', Aktualny_s: 'V prevádzke', Pocet_nabi: '2', Typ_nabi_1: 'Type 2' },
          geometry: { x: 17.122355, y: 48.153205 },
        }],
      };
    });
    await streetWorksAdapter.poll!(h.ctx);
    expect(h.getEntities()).toHaveLength(1);
    expect(h.getEvents()).toHaveLength(0);
  });
});

describe('L16: Bratislava Municipal Cultural Events adapter (events-bratislava)', () => {
  it('classifies Slovak diacritic stems accurately, deduplicates Visit Bratislava + BKIS listings, and snaps to curated venues', async () => {
    expect(classifyBratislavaEvent('New Year at the SND Opera', '', ['events_category-concert'])).toBe('concert');
    // Title keyword 'trh' must win as 'market' even when taxonomy also carries 'events_category-concert'
    expect(classifyBratislavaEvent('Zimný Dobrý trh', 'Live music & food stalls', ['events_category-festival-en', 'events_category-concert'])).toBe('market');
    expect(classifyBratislavaEvent('Šport pre všetkých – Beh Devín', '', [])).toBe('sports');
    expect(classifyBratislavaEvent('Činohra: Premiérové predstavenie', '', [])).toBe('theater');
    expect(classifyBratislavaEvent('Bratislavský maratón', '', [])).toBe('sports');
    expect(classifyBratislavaEvent('Výstava súčasného umenia', '', [])).toBe('museum');
    expect(titleDedupKey('Miloš Biháry – Jazz Trio!')).toBe('milos bihary jazz trio');

    const venuesJson = JSON.parse(readFileSync(join(ROOT, 'cities/bratislava/venues.json'), 'utf8'));
    const { matchVenue } = venueList(venuesJson);
    const now = Date.UTC(2026, 11, 17, 10, 0, 0);

    const events = parseBratislavaCulturalEvents(
      [
        {
          provider: 'Visit Bratislava',
          tag: 'vba',
          posts: [
            {
              id: 27549,
              date_gmt: '2026-12-14T13:17:00',
              modified_gmt: '2026-12-16T09:00:00',
              link: 'https://www.visitbratislava.com/events/celts-of-bratislava/',
              status: 'publish',
              title: { rendered: 'Celts of Bratislava &#8211; Exhibition at Bratislava Castle' },
              class_list: ['events_category-exhibition'],
            },
            {
              id: 27230,
              date_gmt: '2026-12-14T12:00:00',
              link: 'https://www.visitbratislava.com/events/milos-bihary/',
              status: 'publish',
              title: { rendered: 'Miloš Biháry Django Gypsy Jazz Trio' },
              class_list: ['events_category-concert'],
            },
          ],
        },
        {
          provider: 'BKIS Bratislava',
          tag: 'bkis',
          posts: [
            {
              id: 86113,
              date_gmt: '2026-12-14T11:00:00',
              link: 'https://www.bkis.sk/aktualne-podujatia/milos-bihary/',
              status: 'publish',
              title: { rendered: 'Miloš Biháry Django Gypsy Jazz Trio' }, // duplicate across feeds
            },
            {
              id: 86125,
              date_gmt: '2026-12-15T14:00:00',
              link: 'https://www.bkis.sk/aktualne-podujatia/divadelna-prechadzka/',
              status: 'publish',
              title: { rendered: 'Divadelná prechádzka' },
              excerpt: { rendered: '<p>Príďte na špeciálnu divadelnú prechádzku do DPOH na Laurinskej 19!</p>' },
            },
          ],
        },
      ],
      matchVenue,
      now,
    );

    expect(events).toHaveLength(3);
    const castleEv = events.find((e) => e.id === 'ba-cultural-events:vba-27549')!;
    expect(castleEv.kind).toBe('museum');
    expect(castleEv.t).toBe(Date.parse('2026-12-14T13:17:00Z')); // uses date_gmt rather than modified_gmt
    expect(castleEv.props.venue).toBe('bratislava-castle');
    expect(castleEv.lat).toBeCloseTo(48.1421, 3);

    const dpohEv = events.find((e) => e.id === 'ba-cultural-events:bkis-86125')!;
    expect(dpohEv.kind).toBe('theater');
    expect(dpohEv.props.venue).toBe('dpo-hviezdoslava');
    expect(dpohEv.lat).toBeCloseTo(48.1436, 3);

    // Poll resilience when one of the two feeds times out
    const h = mockAdapterCtx(async (url) => {
      if (url.includes('visitbratislava')) throw new Error('timeout');
      return [{ id: 1, date_gmt: new Date(now - 3600e3).toISOString(), link: 'https://www.bkis.sk/aktualne-podujatia/koncert/', status: 'publish', title: { rendered: 'Koncert v Starej tržnici' } }];
    });
    await culturalEventsAdapter.poll!(h.ctx);
    expect(h.getEvents()).toHaveLength(1);
  });
});

describe('L17 & L18: Bratislava venues.json Slovak diacritic matching fix & 60-landmark enrichment', () => {
  const venuesFile = JSON.parse(readFileSync(join(ROOT, 'cities/bratislava/venues.json'), 'utf8'));
  const cityFile = JSON.parse(readFileSync(join(ROOT, 'cities/bratislava/city.json'), 'utf8'));
  const { VENUES, matchVenue } = venueList(venuesFile);

  it('enriches Bratislava to 60 unique, in-bounds venues while preserving all original keys', () => {
    expect(VENUES.length).toBeGreaterThanOrEqual(60);
    expect(new Set(VENUES.map((v) => v.key)).size).toBe(VENUES.length);

    const b = cityFile.bounds;
    const outOfBounds = VENUES.filter((v) => v.lat < b.south || v.lat > b.north || v.lon < b.west || v.lon > b.east);
    expect(outOfBounds).toEqual([]);

    for (const origKey of ['tehelne-pole', 'tipos-arena', 'snd-new', 'snd-historic', 'reduta', 'stara-trznica', 'bratislava-castle', 'devin-castle', 'sng', 'danubiana', 'dpo-hviezdoslava', 'nova-cvernovka']) {
      expect(VENUES.some((v) => v.key === origKey)).toBe(true);
    }
  });

  it('matches Slovak UTF-8 diacritics, inflected forms, English names, and street addresses, keeping buildings ahead of plazas', () => {
    const cases: [string, string][] = [
      ['Stará tržnica', 'stara-trznica'],
      ['Koncert v Starej tržnici', 'stara-trznica'],
      ['Hlavné námestie', 'hlavne-namestie'],
      ['Main Square, Bratislava', 'hlavne-namestie'],
      ['Národný futbalový štadión', 'tehelne-pole'],
      ['TIPOS Aréna', 'tipos-arena'],
      ['Divadlo Nová scéna', 'nova-scena'],
      ['Štúdio L+S', 'studio-ls'],
      ['Slovenské národné divadlo', 'snd-new'],
      ['Slovenská národná galéria', 'sng'],
      ['Slovenská filharmónia', 'reduta'],
      ['Výstava na Bratislavskom hrade', 'bratislava-castle'],
      ['Hrad Devín', 'devin-castle'],
      ['Sad Janka Kráľa', 'sad-janka-krala'],
      ['Primaciálny palác', 'primacialny-palac'],
      ['Múzeum mesta Bratislavy', 'stara-radnica'],
      ['Mirbachov palác', 'mirbachov-palac'],
      ['Modrý kostolík', 'modry-kostolik'],
      ['Dóm sv. Martina', 'dom-sv-martina'],
      ['Univerzita Komenského', 'komenskeho-univerzita'],
      ['Kino Lumière', 'kino-lumiere'],
      ['Areál Divoká voda Čunovo', 'divoka-voda-cunovo'],
      ['Námestie SNP 25, Bratislava', 'stara-trznica'],
      ['Pribinova 17, Eurovea', 'snd-new'], // building beats surrounding Eurovea plaza
    ];

    for (const [input, expectedKey] of cases) {
      expect(matchVenue(input, 'Bratislava')?.key, `matching "${input}"`).toBe(expectedKey);
    }

    // Every single one of all 60 curated Bratislava venues must self-match its own display name
    for (const v of VENUES) {
      expect(matchVenue(v.name, 'Bratislava')?.key, `self-matching "${v.name}"`).toBe(v.key);
    }
    expect(matchVenue('Random Coffee Shop in Košice')).toBeUndefined();
  });
});

describe('L19 & L20: Single-pass O(N) Bratislava intelligence rules, bounded memory & cross-source correlations', () => {
  it('enforces exact MAX_STANDING LRU bound, re-emits Danube flood stage after recovery, and scans aircraft in a single O(N) pass', () => {
    resetStandingLines();
    let count = 0;
    for (let i = 0; i < MAX_STANDING + 40; i++) {
      whenChanged(`key-${i}`, 'sig-1', () => { count++; });
    }
    expect(count).toBe(MAX_STANDING + 40);
    expect(getStandingSize()).toBe(MAX_STANDING);

    // Refresh key-40 (currently oldest surviving key) so LRU keeps it alive when key-999 arrives
    whenChanged('key-40', 'sig-1', () => { count++; });
    whenChanged('key-999', 'sig-1', () => { count++; });
    expect(getStandingSize()).toBe(MAX_STANDING);
    let key40Fired = false;
    whenChanged('key-40', 'sig-1', () => { key40Fired = true; });
    expect(key40Fired).toBe(false);

    // Evicted key-0 must re-emit cleanly
    let key0Fired = false;
    whenChanged('key-0', 'sig-1', () => { key0Fired = true; });
    expect(key0Fired).toBe(true);

    // Danube flood -> normal -> flood round-trip must re-emit flood warning on second crest
    resetStandingLines();
    const danubeRule = RULES.find((r) => r.id === 'danube')!;
    const s1 = mockRuleCtx({ envs: { river: { stageCm: 680, trend: 'rising' } } });
    danubeRule.run(s1.ctx);
    expect(s1.emitted[0].id).toBe('danube-warn');

    const s2 = mockRuleCtx({ envs: { river: { stageCm: 340, trend: 'falling' } } });
    danubeRule.run(s2.ctx);
    expect(s2.emitted[0].id).toBe('danube-level');

    const s3 = mockRuleCtx({ envs: { river: { stageCm: 680, trend: 'rising' } } });
    danubeRule.run(s3.ctx);
    expect(s3.emitted).toHaveLength(1);
    expect(s3.emitted[0].id).toBe('danube-warn');

    // Single-pass aircraft scan + BTS crosswind/low-visibility flight correlation
    const lowPlane: Entity = {
      id: 'adsb:4b1234',
      kind: 'aircraft',
      source: 'adsb',
      label: 'RYR12AB',
      lat: 48.168,
      lon: 17.205,
      alt: 420,
      t: Date.now(),
      basis: 'observed',
      props: { type: 'B738', typeName: 'Boeing 737-800', onGround: false, vr: -3.2 },
    };
    const heavyPlane: Entity = {
      id: 'adsb:heavy1',
      kind: 'aircraft',
      source: 'adsb',
      label: 'ADB1',
      lat: 48.165,
      lon: 17.21,
      alt: 650,
      t: Date.now(),
      basis: 'observed',
      props: { type: 'B744', typeName: 'Boeing 747-400', from: 'Frankfurt', onGround: false, vr: -2.0 },
    };

    // Test visibilityM alone (gusts below threshold, non-fog text) triggers bts-wx-ops via weather-now's visibilityM field
    const { ctx, emitted, entityCalls } = mockRuleCtx({
      entities: [lowPlane, heavyPlane],
      envs: {
        runways: { arrivals: ['31'], departures: ['31'] },
        weather: { gustMps: 6.0, visibilityM: 2400, text: 'Cloudy' },
      },
    });
    RULES.find((r) => r.id === 'aircraft')!.run(ctx);
    // Strict single-pass: c.entities('aircraft') called exactly once
    expect(entityCalls).toEqual([['aircraft']]);
    expect(emitted.some((o) => o.id === 'rare:adsb:heavy1' && o.certainty === 'observed')).toBe(true);
    const wxOps = emitted.find((o) => o.id === 'bts-wx-ops')!;
    expect(wxOps).toBeDefined();
    expect(wxOps.certainty).toBe('correlation');
    expect(wxOps.text).toContain('2.4 km');
  });

  it('infers Staré Mesto/Nivy vs Petržalka cross-Danube bikeshare commuter imbalance in a single pass', () => {
    resetStandingLines();
    const docks: Entity[] = [];
    // 10 full docks in Staré Mesto & Nivy core (90% full)
    for (let i = 0; i < 10; i++) {
      docks.push({
        id: `slovnaft-bajk:c${i}`,
        kind: 'bikeshare',
        source: 'slovnaft-bajk',
        label: `Core ${i}`,
        lat: 48.145 + i * 0.0005,
        lon: 17.112 + i * 0.001,
        t: Date.now(),
        basis: 'observed',
        props: { bikes: 9, capacity: 10 },
      });
    }
    // 10 drained docks in Petržalka south bank (10% full, 8 empty)
    for (let i = 0; i < 10; i++) {
      docks.push({
        id: `ba-nextbike:p${i}`,
        kind: 'bikeshare',
        source: 'ba-nextbike',
        label: `Petržalka ${i}`,
        lat: 48.115 + i * 0.001,
        lon: 17.105 + i * 0.001,
        t: Date.now(),
        basis: 'observed',
        props: { bikes: i < 8 ? 0 : 5, capacity: 10 },
      });
    }

    const { ctx, emitted, entityCalls } = mockRuleCtx({
      entities: docks,
    });
    RULES.find((r) => r.id === 'bikes')!.run(ctx);

    expect(entityCalls).toEqual([['bikeshare']]);
    expect(emitted.some((o) => o.id === 'bikes-commute-imbalance' && o.certainty === 'inferred' && /inbound cross-Danube/.test(o.text))).toBe(true);

    // Automated cycling counters rule: observed fact derived from ba-mobility-counters sensor entities + baseline comparison
    const counterEntities: Entity[] = [
      {
        id: 'ba-mobility-counters:1-stary-most',
        kind: 'sensor',
        source: 'ba-mobility-counters',
        label: 'Mobility counter · Starý Most',
        lat: 48.110442,
        lon: 17.127512,
        t: Date.now(),
        basis: 'observed',
        props: { cyclists24h: 1920 },
      },
      {
        id: 'ba-mobility-counters:10-dunajska',
        kind: 'sensor',
        source: 'ba-mobility-counters',
        label: 'Mobility counter · Dunajská',
        lat: 48.144847,
        lon: 17.116058,
        t: Date.now(),
        basis: 'observed',
        props: { cyclists24h: 1500 },
      },
    ];
    const cycCtx = mockRuleCtx({
      entities: counterEntities,
      baseline: () => ({ mean: 2200, sd: 300, n: 40 }),
    });
    RULES.find((r) => r.id === 'cycling-corridors')!.run(cycCtx.ctx);
    expect(cycCtx.emitted).toHaveLength(1);
    expect(cycCtx.emitted[0].certainty).toBe('observed');
    expect(cycCtx.emitted[0].text).toContain('Starý Most');
    expect(cycCtx.emitted[0].text).toContain('above recent 24-hour norms');
    expect(cycCtx.emitted[0].evidence.map((e: Entity) => e.source)).toEqual(['ba-mobility-counters', 'ba-mobility-counters']);
    expect(cycCtx.emitted[0].sources).toBeUndefined();
  });

  it('correlates Danube rising stage + ALADIN rainfall & high-water AIS vessels, winter inversion smog, SHMÚ severe alerts, and venue mobility', () => {
    resetStandingLines();

    // 1. Danube rising + SHMÚ ALADIN rain + moving vessel
    const devinGauge: Entity = {
      id: 'danube-gauges:5127-sk',
      kind: 'gauge',
      source: 'danube-gauges',
      label: 'Danube at Devín',
      lat: 48.173,
      lon: 16.978,
      t: Date.now(),
      basis: 'observed',
      props: { trend: 'rising', readings: [{ name: 'Water level', value: 495, unit: 'cm' }] },
    };
    const aladinGauge: Entity = {
      id: 'shmu-aladin:32737',
      kind: 'gauge',
      source: 'shmu-aladin',
      label: 'SHMÚ ALADIN · Bratislava centrum',
      lat: 48.156,
      lon: 17.105,
      t: Date.now(),
      basis: 'estimated',
      props: { readings: [{ name: 'Rain (1h)', value: 3.4, unit: 'mm' }, { name: 'Temperature', value: 1.5, unit: '°C' }, { name: 'Wind', value: 1.1, unit: 'm/s' }] },
    };
    const cruiser: Entity = {
      id: 'ais:203999',
      kind: 'vessel',
      source: 'ais',
      label: 'Twin City Liner',
      lat: 48.139,
      lon: 17.112,
      speed: 6.2,
      t: Date.now(),
      basis: 'observed',
      props: {},
    };

    const hydro = mockRuleCtx({
      entities: [devinGauge, aladinGauge, cruiser],
      envs: { river: { stageCm: 540, trend: 'rising' } },
    });
    RULES.find((r) => r.id === 'danube-hydrology')!.run(hydro.ctx);
    expect(hydro.emitted.some((o) => o.id === 'danube-rain-surge' && o.certainty === 'correlation')).toBe(true);
    expect(hydro.emitted.some((o) => o.id === 'danube-highwater-vessels' && o.certainty === 'correlation')).toBe(true);

    // 2. Winter thermal inversion (cold + stagnant wind from ALADIN fallback + poor CAMS EAQI)
    const inv = mockRuleCtx({
      entities: [aladinGauge],
      envs: { bratislavaAir: { eaqi: 68, band: 'Poor', pm25: 34.2 } },
    });
    RULES.find((r) => r.id === 'air-quality')!.run(inv.ctx);
    expect(inv.emitted.some((o) => o.id === 'winter-inversion' && o.certainty === 'inferred')).toBe(true);

    // 3. Active SHMÚ severe wind warning corroborated by live gusts
    const now = Date.UTC(2026, 11, 17, 10, 0, 0);
    const alertEv: CityEvent = {
      id: 'meteoalarm-sk:wind1',
      kind: 'weather-alert',
      source: 'meteoalarm-sk',
      title: 'Severe wind warning (Bratislava)',
      t: now - 1800e3,
      end: now + 7200e3,
      severity: 2,
      basis: 'estimated',
      props: {},
    };
    const shmu = mockRuleCtx({
      now,
      events: [alertEv],
      envs: { weather: { gustMps: 16.2 } },
    });
    RULES.find((r) => r.id === 'shmu-alerts')!.run(shmu.ctx);
    expect(shmu.emitted).toHaveLength(1);
    expect(shmu.emitted[0].certainty).toBe('correlation');
    expect(shmu.emitted[0].text).toContain('58 km/h');

    // 4. Venue event + nearby bikeshare correlation: undated listings (start == null) and far-future listings must be ignored
    const nearbyDocks: Entity[] = [0, 1, 2].map((i) => ({
      id: `ba-nextbike:near${i}`,
      kind: 'bikeshare',
      source: 'ba-nextbike',
      label: `Eurovea ${i}`,
      lat: 48.1403 + i * 0.0005,
      lon: 17.1218 + i * 0.0005,
      t: now,
      basis: 'observed',
      props: { bikes: 6, capacity: 12 },
    }));

    const undatedEv: CityEvent = {
      id: 'ba-cultural-events:vba-undated',
      kind: 'concert',
      source: 'ba-cultural-events',
      title: 'Undated Listing',
      place: 'Slovak National Theatre',
      lat: 48.1401,
      lon: 17.1214,
      t: now - 86400e3,
      severity: 0,
      basis: 'scheduled',
      props: { venue: 'snd-new' },
    };
    const farFutureEv: CityEvent = {
      ...undatedEv,
      id: 'ba-cultural-events:vba-future',
      start: now + 5 * 3600e3,
    };
    const vmobNone = mockRuleCtx({ now, events: [undatedEv, farFutureEv], entities: nearbyDocks });
    RULES.find((r) => r.id === 'venue-mobility')!.run(vmobNone.ctx);
    expect(vmobNone.emitted).toEqual([]);

    const activeConcertEv: CityEvent = {
      ...undatedEv,
      id: 'ba-cultural-events:vba-1',
      title: 'New Year Concert',
      start: now - 30 * 60e3,
      end: now + 90 * 60e3,
    };
    const vmob = mockRuleCtx({ now, events: [undatedEv, activeConcertEv], entities: nearbyDocks });
    RULES.find((r) => r.id === 'venue-mobility')!.run(vmob.ctx);
    expect(vmob.emitted).toHaveLength(1);
    expect(vmob.emitted[0].id).toBe('venue-mob:ba-cultural-events:vba-1');
    expect(vmob.emitted[0].certainty).toBe('correlation');
  });
});
