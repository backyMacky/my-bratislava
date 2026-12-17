import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { CITY } from '../shared/city.ts';
import { HttpError, type AdapterContext } from '../server/src/core/adapter.ts';
import { parseSensorCommunity, parseSensorTs, MAX_SENSOR_LOCATIONS } from '../server/src/adapters/env/sensors.ts';
import { readings } from '../server/src/adapters/env/_readings.ts';
import {
  MAX_CALLSIGN_CACHE,
  MAX_ROUTE_AIRLINES,
  resetRouteCachesForTest,
  route,
  routeCacheStats,
  seedRouteDataForTest,
  warm,
} from '../server/src/adapters/air/_routes.ts';
import { aircraftTypeName } from '../server/src/adapters/air/_types.ts';
import { AIRLINE, CARRIERS, withhold, type Ac } from '../server/src/adapters/air/_privacy.ts';
import { fetchAircraftSnapshot, medianQnh, parseAircraftBatch, type ProviderState } from '../server/src/adapters/air/aircraft.ts';
import {
  clean,
  Fleet,
  getFleet,
  inSeaBounds,
  mmsiCountry,
  nice,
  normalizeMmsi,
  parseOpenWatersFeatures,
  resetFleetsForTest,
  shipClass,
} from '../server/src/adapters/sea/_ais.ts';
import weatherAdapter, { condition, parseCurrentWeather, resetWeatherStateForTest } from '../server/src/adapters/env/weather.ts';
import {
  airAdapter,
  euAqiCategory,
  forecastAdapter,
  isUsClimateAirport,
  parseForecastHourly,
  parseOpenMeteoAir,
  resetForecastStateForTest,
} from '../server/src/adapters/env/forecast.ts';
import { fromOmm, look, sgp4, sunlit, type Look, type Vec } from '../server/src/adapters/science/_orbit.ts';
import { altaz, moon, moonEcl, moonEl, planet, planetEl, PLANETS, sun } from '../server/src/adapters/science/_astro.ts';
import {
  clock,
  compileSatellites,
  computeSkyState,
  day,
  findPasses,
  LAT,
  LON,
  resetSatCacheForTest,
  riseSet,
  satCacheStats,
} from '../server/src/adapters/science/sky.ts';
import { isUsAtlanticCoast, scanKpForecast, scanOvationAurora } from '../server/src/adapters/science/space.ts';
import { parseInaturalistResults, parseLatLon100m, validTaxon } from '../server/src/adapters/science/wildlife.ts';
import { isEuroMedRegion, parseEarthquakeBatches } from '../server/src/adapters/science/earth.ts';
import { parseSeismographText } from '../server/src/adapters/science/earth-more.ts';

type MockOverrides = Omit<Partial<AdapterContext>, 'json' | 'cacheGet'> & {
  json?: (url: string, opts?: any) => Promise<any>;
  cacheGet?: (key: string) => any;
};

function mockCtx(overrides: MockOverrides = {}): AdapterContext {
  const kv = new Map<string, any>();
  const envs = new Map<string, any>();
  return {
    json: async () => ({}) as any,
    text: async () => '',
    buffer: async () => Buffer.alloc(0),
    setEntities: () => {},
    upsertEntities: () => {},
    setEvents: () => {},
    upsertEvents: () => {},
    env: (key, value, t = Date.now(), basis = 'observed') => {
      envs.set(key, { key, value, t, source: 'test', basis });
    },
    getEnv: (key) => envs.get(key),
    cacheGet: (k) => kv.get(k),
    cacheSet: (k, v) => { kv.set(k, v); },
    secret: () => undefined,
    alive: () => {},
    log: () => {},
    signal: new AbortController().signal,
    ...overrides,
  } as AdapterContext;
}

const BA_BOX = { south: 48.015, west: 16.95, north: 48.24, east: 17.27 };
const BA_SEA: readonly [number, number, number, number] = [48.03, 16.93, 48.2, 17.28];

describe('L21: Sensor.Community single-pass filter, outlier rejection & bounded memory', () => {
  it('merges out-of-order SDS011 + BME280 packets per location without sorting and rejects hardware spikes', () => {
    const rows = [
      // Newer particulate packet arrives BEFORE older packet in unsorted payload
      {
        timestamp: '2026-12-17 07:05:00',
        location: { id: 101, latitude: '48.145', longitude: '17.108', indoor: 0 },
        sensordatavalues: [
          { value_type: 'P1', value: '24.6' },
          { value_type: 'P2', value: '999.9' }, // stuck SDS011 PM2.5 > 500 spike -> rejected
        ],
      },
      {
        timestamp: '2026-12-17 07:02:00',
        location: { id: 101, latitude: '48.145', longitude: '17.108', indoor: 0 },
        sensordatavalues: [
          { value_type: 'P1', value: '19.1' }, // older than 07:05:00 -> must NOT overwrite 24.6
          { value_type: 'P2', value: '11.4' }, // valid PM2.5 -> kept!
        ],
      },
      {
        timestamp: '2026-12-17 07:04:30',
        location: { id: 101, latitude: '48.145', longitude: '17.108', indoor: 0 },
        sensordatavalues: [
          { value_type: 'temperature', value: '4.2' },
          { value_type: 'humidity', value: '78.5' },
          { value_type: 'pressure_at_sealevel', value: '102140' },
        ],
      },
      // Indoor sensor -> skipped
      {
        timestamp: '2026-12-17 07:05:10',
        location: { id: 102, latitude: '48.145', longitude: '17.108', indoor: 1 },
        sensordatavalues: [{ value_type: 'P1', value: '12.0' }],
      },
      // Out-of-bounds Vienna sensor -> skipped before timestamp parse
      {
        timestamp: '2026-12-17 07:05:10',
        location: { id: 103, latitude: '48.21', longitude: '16.37', indoor: 0 },
        sensordatavalues: [{ value_type: 'P1', value: '15.0' }],
      },
      // Pure hardware spike station (SDS011 1999.9 & BME280 -142 °C) -> omitted completely
      {
        timestamp: '2026-12-17 07:05:15',
        location: { id: 104, latitude: '48.150', longitude: '17.115', indoor: 0 },
        sensordatavalues: [
          { value_type: 'P1', value: '1999.90' },
          { value_type: 'temperature', value: '-142.5' },
          { value_type: 'humidity', value: '135.0' },
        ],
      },
    ];

    const entities = parseSensorCommunity(rows, BA_BOX);
    expect(entities).toHaveLength(1);
    expect(entities[0].id).toBe('sensor-community:101');
    expect(entities[0].t).toBe(Date.UTC(2026, 11, 17, 7, 5, 0));
    const r = entities[0].props.readings as { name: string; value: number; unit: string }[];
    expect(r).toEqual([
      { name: 'PM10', value: 24.6, unit: 'µg/m³' },
      { name: 'PM2.5', value: 11.4, unit: 'µg/m³' },
      { name: 'Temperature', value: 4.2, unit: '°C' },
      { name: 'Humidity', value: 78.5, unit: '%' },
      { name: 'Pressure', value: 1021, unit: 'hPa' },
    ]);
  });

  it('enforces bounded location memory cap and benchmarks faster than full-array sort', () => {
    expect(MAX_SENSOR_LOCATIONS).toBe(1000);
    expect(parseSensorTs('2026-12-17 07:05:12')).toBe(Date.UTC(2026, 11, 17, 7, 5, 12));

    const dataset: any[] = [];
    for (let i = 0; i < 5000; i++) {
      const inside = i % 6 === 0;
      dataset.push({
        timestamp: `2026-12-17 07:0${i % 6}:${String(i % 60).padStart(2, '0')}`,
        location: {
          id: inside ? i % 180 : 1000 + i,
          latitude: inside ? String(48.05 + (i % 150) * 0.001) : String(48.2 + (i % 50) * 0.02),
          longitude: inside ? String(17.0 + (i % 200) * 0.001) : String(16.2 + (i % 40) * 0.01),
          indoor: i % 19 === 0 ? 1 : 0,
        },
        sensordatavalues: i % 2 === 0
          ? [{ value_type: 'P1', value: '21.3' }, { value_type: 'P2', value: '9.8' }]
          : [{ value_type: 'temperature', value: '3.7' }, { value_type: 'humidity', value: '81.0' }],
      });
    }

    const capped = parseSensorCommunity(dataset, BA_BOX, 50);
    expect(capped.length).toBeLessThanOrEqual(50);

    // Micro-benchmark: legacy O(N log N) sort + Map allocation vs L21 single-pass O(N)
    const NAME: Record<string, [string, string, number]> = {
      P1: ['PM10', 'µg/m³', 1], P2: ['PM2.5', 'µg/m³', 1],
      temperature: ['Temperature', '°C', 1], humidity: ['Humidity', '%', 1],
    };
    const legacyRun = (input: any[]) => {
      const copy = input.slice();
      const by = new Map<any, any>();
      for (const s of copy.sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1))) {
        const lat = +s.location.latitude, lon = +s.location.longitude, t = Date.parse(s.timestamp.replace(' ', 'T') + 'Z');
        if (s.location.indoor || !(lat >= BA_BOX.south && lat <= BA_BOX.north && lon >= BA_BOX.west && lon <= BA_BOX.east)) continue;
        const e = by.get(s.location.id) ?? { lat, lon, t, rows: new Map() }; e.t = Math.max(e.t, t);
        for (const v of s.sensordatavalues) { const n = NAME[v.value_type]; if (n && Number.isFinite(+v.value)) e.rows.set(n[0], [n[0], +v.value * n[2], n[1]]); }
        by.set(s.location.id, e);
      }
      return [...by].map(([id, e]) => ({ id: 'sensor-community:' + id, readings: readings([...e.rows.values()]) }));
    };

    // Warmup
    const baseOut = legacyRun(dataset);
    const optOut = parseSensorCommunity(dataset, BA_BOX);
    expect(optOut.length).toBe(baseOut.length);

    const t0 = performance.now();
    for (let k = 0; k < 15; k++) legacyRun(dataset);
    const legacyMs = performance.now() - t0;

    const t1 = performance.now();
    for (let k = 0; k < 15; k++) parseSensorCommunity(dataset, BA_BOX);
    const optMs = performance.now() - t1;

    console.log(`[bench L21 sensors 5k×15] legacy=${legacyMs.toFixed(1)}ms -> opt=${optMs.toFixed(1)}ms (${(legacyMs / Math.max(0.1, optMs)).toFixed(2)}x)`);
    expect(optMs).toBeLessThan(legacyMs);
  });
});

describe('L22: Bounded LRU route & callsign cache, negative-lookup TTL & European aircraft types/carriers', () => {
  it('bounds airline & callsign LRU caches, honours negative-lookup TTL, and handles 404 airline CSVs without 60s stall', async () => {
    resetRouteCachesForTest();
    const airports: Record<string, [string, string, number, number]> = {
      LZIB: ['BTS', 'Bratislava', 48.17, 17.213],
      LOWW: ['VIE', 'Vienna', 48.11, 16.57],
      EGSS: ['STN', 'London', 51.885, 0.235],
      LEMD: ['MAD', 'Madrid', 40.472, -3.561],
    };
    const manyAirlines: Record<string, Record<string, string>> = {};
    for (let i = 0; i < MAX_ROUTE_AIRLINES + 20; i++) {
      const code = String.fromCharCode(65 + Math.floor(i / 26)) + String.fromCharCode(65 + (i % 26)) + 'A';
      manyAirlines[code] = { [`${code}1`]: 'EGSS-LZIB' };
    }
    manyAirlines.RYR = { RYR4212: 'EGSS-LZIB', RYR9999: 'LEMD-EGSS' };
    seedRouteDataForTest({ airports, airlines: { RYR: 'Ryanair', WZZ: 'Wizz Air', AXE: 'AirExplore' }, routes: manyAirlines });

    expect(routeCacheStats().airlineTables).toBe(MAX_ROUTE_AIRLINES);
    const leg = route('RYR4212', 48.4, 16.5, undefined, 1_000_000);
    expect(leg).toEqual({ from: 'London (STN)', to: 'Bratislava (BTS)', fromIata: 'STN', toIata: 'BTS' });

    // Mapped callsign currently off-corridor (detour too large) is NOT treated as position-independent negative:
    // moving >= 0.35° onto the corridor within 30 min re-evaluates and resolves the leg!
    expect(route('RYR4212', 41.0, 2.0, undefined, 1_000_000)).toBeUndefined(); // Barcelona: off STN->BTS corridor
    expect(route('RYR4212', 41.1, 2.1, undefined, 1_005_000)).toBeUndefined(); // < 0.35° move: cached negative hit
    expect(route('RYR4212', 48.3, 16.8, undefined, 1_010_000)).toEqual({
      from: 'London (STN)', to: 'Bratislava (BTS)', fromIata: 'STN', toIata: 'BTS',
    });

    // Unmapped callsigns (!raw) are position-independent negatives and stay bounded by MAX_CALLSIGN_CACHE
    expect(route('RYR7654', 41.0, 2.0, undefined, 1_000_000)).toBeUndefined();
    expect(route('RYR7654', 48.3, 16.8, undefined, 1_010_000)).toBeUndefined();
    for (let i = 0; i < MAX_CALLSIGN_CACHE + 60; i++) {
      expect(route(`RYR${5000 + i}`, 48.15, 17.12, undefined, 1_000_000)).toBeUndefined();
    }
    expect(routeCacheStats().callsignEntries).toBeLessThanOrEqual(MAX_CALLSIGN_CACHE);

    // 404 airline route CSV caches empty `{}` with negative TTL and allows next airline to warm after 3s (not 63s)
    let fetches: string[] = [];
    const ctx = mockCtx({
      text: async (url) => {
        fetches.push(url);
        if (url.includes('/AXE-all.csv')) throw new HttpError(404, url);
        return 'Callsign,AirportCodes\nWZZ101,EGSS-LZIB\n';
      },
    });
    warm(ctx, ['AXE501', 'WZZ101'], 2_000_000);
    await new Promise((r) => setTimeout(r, 15));
    expect(ctx.cacheGet('routes:AXE')).toEqual({});
    // Only 3.1s later (not 60s!), warming proceeds immediately to WZZ and skips AXE due to negative cache
    warm(ctx, ['AXE501', 'WZZ101'], 2_003_100);
    await new Promise((r) => setTimeout(r, 15));
    expect(fetches).toHaveLength(2);
    expect(fetches[1]).toContain('/WZZ-all.csv');
    expect(route('WZZ101', 48.3, 16.8, undefined, 2_005_000)?.toIata).toBe('BTS');
  });

  it('resolves European regional aircraft types, BTS/VIE carriers, and benchmarks hot callsign cache', () => {
    expect(aircraftTypeName('BCS3')).toBe('Airbus A220-300');
    expect(aircraftTypeName('AT76')).toBe('ATR 72-600');
    expect(aircraftTypeName('E195')).toBe('Embraer 195');
    expect(aircraftTypeName('E295')).toBe('Embraer E195-E2');
    expect(aircraftTypeName('DA42')).toBe('Diamond DA42');
    expect(aircraftTypeName('L410')).toBe('Let L-410 Turbolet');

    for (const c of ['RYR', 'RYS', 'MAY', 'WZZ', 'TVS', 'AXE', 'LDA', 'EJU', 'EWG', 'AEE', 'BCS']) {
      expect(CARRIERS.has(c), c).toBe(true);
    }
    expect(withhold({ hex: '505c01', ownOp: 'AIR-TRANSPORT EUROPE', t: 'A109' })).toBe('medical');
    expect(withhold({ hex: '440123', ownOp: 'OEAMTC FLUGRETTUNG', t: 'EC35' })).toBe('medical');
    expect(withhold({ hex: '' as any })).toBe('malformed');

    const calls = ['RYR4212', 'WZZ101', 'RYR7777', 'WZZ8888', 'AXE404'];
    const t0 = performance.now();
    for (let i = 0; i < 25000; i++) {
      route(calls[i % calls.length], 48.16, 17.18, undefined, 2_010_000);
    }
    const cachedMs = performance.now() - t0;
    console.log(`[bench L22 route LRU 25k lookups] ${cachedMs.toFixed(2)}ms`);
    expect(cachedMs).toBeLessThan(250);
  });
});

describe('L23: Aircraft fast adsb.fi -> adsb.lol failover, malformed frame guards & zero-alloc QNH', () => {
  it('fails over immediately from adsb.fi timeout/error to adsb.lol in the same poll and backs off exponentially within the 500/day budget', async () => {
    const state: ProviderState = { fiAfter: 0, fiFails: 0, lolAfter: 0, lolFails: 0, lolAt: 0, fiError: undefined };
    const urls: string[] = [];
    const ctx = mockCtx({
      json: async (url, opts) => {
        urls.push(`${url}|${opts?.timeoutMs}`);
        if (url.includes('adsb.fi')) throw new HttpError(503, url);
        return { now: 1797166400, ac: [{ hex: '4ca123', flight: 'RYR4212 ', lat: 48.17, lon: 17.21, alt_baro: 3500, gs: 180 }] };
      },
    });

    const snap = await fetchAircraftSnapshot(ctx, state, 1_000_000);
    expect(snap?.via).toBe('adsb.lol');
    expect(snap?.list).toHaveLength(1);
    expect(urls[0]).toContain('|4500'); // sub-5s adsb.fi timeout
    expect(state.fiAfter).toBe(1_015_000); // 15s initial backoff instead of 40s
    expect(state.lolFails).toBe(0);

    // Simulate continuous 5s ticks when adsb.lol fails 20+ times in a row (and across a full 24h day):
    // Backoff steps exponentially 15s -> 30s -> 60s -> 120s -> 175s (budget cap), keeping 24h requests <= 500!
    const failState: ProviderState = { fiAfter: Number.MAX_SAFE_INTEGER, fiFails: 8, lolAfter: 0, lolFails: 0, lolAt: 0, fiError: new Error('fi down') };
    const attemptTimes: number[] = [];
    const failCtx = mockCtx({
      json: async (url) => {
        attemptTimes.push(simNow);
        throw new HttpError(502, url);
      },
    });
    let simNow = 0;
    for (let tick = 0; tick < 86_400_000 / 5000; tick++) {
      simNow = tick * 5000;
      try { await fetchAircraftSnapshot(failCtx, failState, simNow); } catch { /* expected outage */ }
    }
    expect(attemptTimes.length).toBeGreaterThanOrEqual(20);
    // First 20 consecutive failures follow 15s -> 30s -> 60s -> 120s -> 175s... capped at keyless budget pace
    const gaps = attemptTimes.slice(1, 20).map((t, i) => t - attemptTimes[i]);
    expect(gaps.slice(0, 6)).toEqual([15_000, 30_000, 60_000, 120_000, 175_000, 175_000]);
    // Total adsb.lol requests across a full 24 hours of continuous 5s-tick failures stays <= 500/day keyless budget!
    expect(attemptTimes.length).toBeLessThanOrEqual(500);

    // Honour Retry-After when larger than exponential backoff, and reset lolFails on success
    const retryState: ProviderState = { fiAfter: Number.MAX_SAFE_INTEGER, fiFails: 1, lolAfter: 0, lolFails: 0, lolAt: 950_000, fiError: new Error('fi down') };
    const raCtx = mockCtx({ json: async (url) => { throw new HttpError(429, url, 240_000); } });
    await fetchAircraftSnapshot(raCtx, retryState, 1_000_000);
    expect(retryState.lolAfter).toBe(1_240_000);
    expect(retryState.lolFails).toBe(1);
    await fetchAircraftSnapshot(ctx, retryState, 1_250_000);
    expect(retryState.lolFails).toBe(0);
  });

  it('guards malformed ADS-B frames, matches medianQnh without array allocations, and benchmarks 1,000-aircraft batch', () => {
    const frames: Ac[] = [
      { hex: '4ca111', flight: 'RYR4212 ', lat: 48.17, lon: 17.20, alt_baro: 4000, gs: 210, track: 220, nav_qnh: 1020.0 },
      { hex: undefined as any, lat: 48.15, lon: 17.10 }, // missing hex
      { hex: '4ca222', lat: 0, lon: 0, flight: 'WZZ101' }, // null-island glitch
      { hex: '4ca333', lat: NaN, lon: 17.1, flight: 'WZZ102' }, // NaN coordinate
      { hex: '4ca444', lat: 95, lon: 17.1, flight: 'WZZ103' }, // out-of-range lat
      { hex: '4ca555', lat: 48.16, lon: 17.15, seen_pos: 95, flight: 'WZZ104' }, // stale airborne > 60s
      { hex: '4ca666', lat: 48.16, lon: 17.15, seen_pos: -5, flight: 'WZZ105' }, // negative seen_pos
      { hex: '4ca777', flight: 'TVS123  ', lat: 48.18, lon: 17.22, alt_geom: 999999, gs: -40, track: 420, nav_qnh: 1021.0 }, // corrupt alt/gs/track clamped/omitted safely
    ];
    const cleared = new Map<string, number>();
    const parsed = parseAircraftBatch(frames, 1_700_000_000_000, 1_700_000_000_000, 'adsb.lol', cleared);
    expect(parsed.entities).toHaveLength(2);
    expect(parsed.entities[0].props.callsign).toBe('RYR4212');
    expect(parsed.entities[1].props.callsign).toBe('TVS123');
    expect(parsed.entities[1].alt).toBeUndefined();
    expect(parsed.entities[1].speed).toBeUndefined();
    expect(parsed.entities[1].heading).toBeUndefined();

    // Batch benchmark: 1,000 ADS-B records
    const bigBatch: Ac[] = [];
    for (let i = 0; i < 1000; i++) {
      bigBatch.push({
        hex: (0x4ca000 + i).toString(16),
        flight: i % 3 === 0 ? `RYR${100 + (i % 800)} ` : i % 3 === 1 ? `WZZ${200 + (i % 700)} ` : undefined,
        t: i % 2 === 0 ? 'B738' : 'A21N',
        lat: 48.05 + (i % 200) * 0.001,
        lon: 17.0 + (i % 250) * 0.001,
        alt_baro: 1500 + (i % 35) * 1000,
        gs: 160 + (i % 300),
        track: (i * 17) % 360,
        baro_rate: -500 + (i % 10) * 100,
        seen_pos: i % 20,
        nav_qnh: 1018 + (i % 7),
        ownOp: i % 3 === 2 ? 'PRIVATE OWNER' : undefined,
      });
    }

    const legacyQnh = (list: Ac[]) => {
      const qnhs = list.map((a) => a.nav_qnh).filter((q): q is number => !!q && q > 940 && q < 1060 && Math.abs(q - 1013.25) > 0.3).sort((a, b) => a - b);
      return qnhs.length >= 5 ? qnhs[qnhs.length >> 1] : 1013.25;
    };
    expect(medianQnh(bigBatch)).toBe(legacyQnh(bigBatch));

    const t0 = performance.now();
    for (let k = 0; k < 20; k++) parseAircraftBatch(bigBatch, 1_700_000_000_000, 1_700_000_000_000 + k * 5000, 'adsb.fi', cleared);
    const batchMs = performance.now() - t0;
    console.log(`[bench L23 aircraft 1000×20] ${batchMs.toFixed(1)}ms (${(batchMs / 20).toFixed(2)}ms/tick)`);
    expect(batchMs).toBeLessThan(1000);
  });
});

describe('L24 & L25: Danube AIS bbox pre-filter, persistent Fleet, MMSI coalescing & European vessel classification', () => {
  it('pre-filters out-of-bbox & 91/181 sentinels before static learning, coalesces duplicate MMSIs, and reuses persistent Fleet', () => {
    resetFleetsForTest();
    const ctx = mockCtx();
    const fleet = getFleet('openwaters', ctx);
    const now = 1_700_000_000_000;

    const features = [
      // Out-of-bounds vessel (Hamburg) -> skipped before fleet.learn!
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [9.95, 53.54] },
        properties: { mmsi: 211999999, name: 'HAMBURG TUG@@@', type: 52, seen: now - 10_000 },
      },
      // AIS not-available 181/91 sentinel -> skipped
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [181, 91] },
        properties: { mmsi: 267111111, name: 'BAD GPS', type: 70, seen: now - 5_000 },
      },
      // Stale Danube fix (> 65m old) -> skipped
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [17.11, 48.138] },
        properties: { mmsi: 267222222, name: 'STALE BARGE', type: 70, seen: now - 90 * 60e3 },
      },
      // Duplicate MMSI on Danube in Bratislava: older report + newer report -> coalesced to 1 entity with newest position & timestamp!
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [17.105, 48.139] },
        properties: { mmsi: 269057411, name: 'VIKING LIF@@@@', type: 60, length: 135, beam: 11.4, destination: 'BUDAPEST@@', sog: 9.2, cog: 112, heading: 511, nav_status: 0, seen: now - 30_000 },
      },
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [17.112, 48.138] },
        properties: { mmsi: 269057411, name: 'VIKING LIF', type: 60, sog: 9.6, cog: 115, heading: 511, nav_status: 15, seen: now - 5_000 },
      },
    ];

    const out = parseOpenWatersFeatures(features, fleet, now, BA_SEA);
    expect(out).toHaveLength(1);
    expect(fleet.statics.has('211999999')).toBe(false); // out-of-bbox never polluted statics
    expect(out[0].lat).toBe(48.138);
    expect(out[0].lon).toBe(17.112);
    expect(out[0].t).toBe(now - 5_000);
    expect(out[0].heading).toBe(115); // hdg=511 ignored, fell back cleanly to cog=115
    expect(out[0].props.status).toBeUndefined(); // nav_status=15 ("not defined") omitted
    expect(out[0].props.class).toBe('cruise');
    expect(out[0].props.type).toBe('River cruise ship');
    expect(out[0].props.flag).toBe('Switzerland');
    expect(out[0].props.dest).toBe('Budapest');
    // Persistent Fleet returns exact same instance across polls
    expect(getFleet('openwaters', ctx)).toBe(fleet);
  });

  it('classifies European inland waterway / Danube vessels, MID flags, ERI 8xxx codes, and benchmarks 2,000-feature snapshot', () => {
    expect(mmsiCountry('267001234')).toBe('Slovakia');
    expect(mmsiCountry('203999111')).toBe('Austria');
    expect(mmsiCountry('211234567')).toBe('Germany');
    expect(mmsiCountry('243111222')).toBe('Hungary');
    expect(mmsiCountry('244555666')).toBe('Netherlands');
    expect(mmsiCountry('264777888')).toBe('Romania');
    expect(normalizeMmsi('002670100')).toBeUndefined(); // shore station rejected
    expect(normalizeMmsi(267123456)).toBe('267123456');

    expect(shipClass({ type: 60, length: 135, beam: 11.4, name: 'AMAMAGNA' })).toEqual({ class: 'cruise', kindName: 'River cruise ship' });
    expect(shipClass({ type: 60, length: 290, beam: 36, name: 'QUEEN MARY 2' })).toEqual({ class: 'cruise', kindName: 'Cruise ship' });
    expect(shipClass({ type: 40, length: 39, beam: 11, name: 'TWIN CITY LINER' })).toEqual({ class: 'ferry', kindName: 'High-speed passenger craft' });
    expect(shipClass({ type: 70, length: 175, beam: 22 }, 12)).toEqual({ class: 'cargo', kindName: 'Pushed barge convoy' });
    expect(shipClass({ type: 8020, length: 110, beam: 11 })).toEqual({ class: 'tanker', kindName: 'Inland tanker' });
    expect(shipClass({ type: 8440, length: 110, beam: 11.4 })).toEqual({ class: 'cruise', kindName: 'River cruise ship' });
    expect(nice('KFGS A-ROSA DONNA')).toBe('KFGS A-Rosa Donna');

    // Benchmark: 2,000 GeoJSON features (80% outside Danube bbox, 20% inside across 120 vessels) × 20 polls
    resetFleetsForTest();
    const seededStatics: [string, any][] = [];
    for (let i = 0; i < 1500; i++) {
      seededStatics.push([String(211000000 + i), { name: `VESSEL ${i}`, type: 70, length: 110, beam: 11.4 }]);
    }
    const ctx = mockCtx({
      cacheGet: ((k: string) => (k === 'salt' ? 'benchsalt123' : k === 'static' ? seededStatics : undefined)) as any,
    });
    const now = 1_700_000_000_000;
    const features: any[] = [];
    for (let i = 0; i < 2000; i++) {
      const inside = i % 5 === 0;
      const mmsi = 267100000 + (inside ? i % 120 : 1000 + i);
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: inside ? [17.0 + (i % 120) * 0.002, 48.12 + (i % 40) * 0.001] : [14.0 + (i % 50) * 0.05, 50.0] },
        properties: { mmsi, name: `MS DANUBE ${mmsi % 200}@@@`, type: 60, length: 110, beam: 11.4, sog: 8.5, cog: 110, seen: now - (i % 30) * 1000 },
      });
    }

    const legacyPoll = () => {
      const statics = new Map(ctx.cacheGet<[string, any][]>('static') ?? []);
      const out: any[] = [];
      for (const f of features) {
        const p = f.properties, c = f.geometry.coordinates;
        const mmsi = String(p.mmsi).padStart(9, '0');
        statics.set(mmsi, { ...(statics.get(mmsi) ?? {}), name: clean(p.name), type: p.type, length: p.length, beam: p.beam, t: now });
        if (!(c[1] >= BA_SEA[0] && c[1] <= BA_SEA[2] && c[0] >= BA_SEA[1] && c[0] <= BA_SEA[3])) continue;
        out.push({ id: `openwaters:${createHash('sha1').update('benchsalt123' + mmsi).digest('hex').slice(0, 12)}`, lat: c[1], lon: c[0] });
      }
      return out;
    };

    const t0 = performance.now();
    for (let k = 0; k < 20; k++) legacyPoll();
    const legacyMs = performance.now() - t0;

    const fleet = getFleet('openwaters', ctx);
    const t1 = performance.now();
    for (let k = 0; k < 20; k++) parseOpenWatersFeatures(features, fleet, now + k * 1000, BA_SEA);
    const optMs = performance.now() - t1;

    console.log(`[bench L24 AIS 2k×20] legacy=${legacyMs.toFixed(1)}ms -> opt=${optMs.toFixed(1)}ms (${(legacyMs / Math.max(0.1, optMs)).toFixed(2)}x)`);
    expect(optMs).toBeLessThan(legacyMs);
  });
});

describe('L26 & L27: Open-Meteo validation, European timezone/AQI & unchanged-observation short-circuiting', () => {
  it('validates gust/pressure/visibility/precip bounds and short-circuits unchanged weather-now observations', async () => {
    resetWeatherStateForTest();
    expect(condition(68, 0.9)).toBe('sleet');
    expect(condition(83, 0.8)).toBe('sleet');
    expect(condition(85, 0.8)).toBe('snow');

    const parsed = parseCurrentWeather({
      time: 1_700_000_000,
      interval: 0, // invalid interval -> falls back safely to 900s instead of Infinity
      temperature_2m: 4.36,
      apparent_temperature: 1.12,
      relative_humidity_2m: 104, // clamped to 100
      wind_speed_10m: 8.4,
      wind_gusts_10m: 7.1, // interpolated gust < wind -> clamped up to windMps (8.4)
      wind_direction_10m: -15, // normalized to 345°
      pressure_msl: 450, // unphysical < 870 hPa -> omitted
      visibility: -50, // negative -> omitted
      cloud_cover: 75,
      precipitation: 0.4, // 0.4 mm / 15m = 1.6 mm/h
      snowfall: -1, // negative -> omitted
      weather_code: 61,
      is_day: 1,
    });
    expect(parsed.reading.tempC).toBe(4.4);
    expect(parsed.reading.humidity).toBe(100);
    expect(parsed.reading.windMps).toBe(8.4);
    expect(parsed.reading.gustMps).toBe(8.4);
    expect(parsed.reading.windDir).toBe(345);
    expect(parsed.reading.pressureHpa).toBeUndefined();
    expect(parsed.reading.visibilityM).toBeUndefined();
    expect(parsed.reading.precipMmH).toBe(1.6);
    expect(parsed.reading.snowMmH).toBeUndefined();
    expect(parsed.reading.wx).toBe('rain');

    let envWrites = 0;
    const sample = {
      current: {
        time: 1_700_000_900, interval: 900, temperature_2m: 5.2, relative_humidity_2m: 72,
        wind_speed_10m: 4.1, wind_gusts_10m: 6.8, pressure_msl: 1018.4, visibility: 24000,
        cloud_cover: 20, precipitation: 0, weather_code: 1, is_day: 1,
      },
    };
    const baseCtx = mockCtx();
    const ctx = mockCtx({
      json: async () => sample,
      env: (k, v, t, b) => { envWrites++; baseCtx.env(k, v, t, b); },
      getEnv: (k) => baseCtx.getEnv(k),
    });
    await weatherAdapter.poll!(ctx);
    await weatherAdapter.poll!(ctx); // identical 15-min model step -> short-circuited!
    expect(envWrites).toBe(1);

    sample.current = { ...sample.current, temperature_2m: 5.6 };
    await weatherAdapter.poll!(ctx); // changed reading -> emitted!
    expect(envWrites).toBe(2);
  });

  it('uses city timezone, skips US-only AirNow & RCC-ACIS downloads in Europe, and enriches European AQI', async () => {
    resetForecastStateForTest();
    expect(isUsClimateAirport('LZIB', false)).toBe(false);
    expect(isUsClimateAirport('LOWW', false)).toBe(false);
    expect(isUsClimateAirport('KBOS', true)).toBe(true);
    expect(isUsClimateAirport('KDCA', false)).toBe(true);
    expect(euAqiCategory(18)).toBe('Good');
    expect(euAqiCategory(45)).toBe('Moderate');

    const nowSec = Math.floor(Date.now() / 1000);
    const requestedUrls: string[] = [];
    let envCalls = 0;
    const forecastData = {
      hourly: {
        time: Array.from({ length: 12 }, (_, i) => nowSec + i * 3600),
        temperature_2m: [4.24, 3.81, 3.12, 2.9, 2.5, 2.1, 1.8, 1.6, 2.0, 3.1, 4.0, 4.5],
        cloud_cover: [40, 65, 90, 80, 70, 60, 50, 45, 40, 35, 30, 25],
        precipitation: [0, 0.25, 1.1, 0.4, 0, 0, 0, 0, 0, 0, 0, 0],
        snowfall: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        wind_speed_10m: [3.44, 4.12, 5.01, 4.8, 4.2, 3.9, 3.5, 3.2, 3.6, 4.0, 4.3, 4.1],
        wind_direction_10m: [290, 300, 315, 310, 305, 300, 295, 290, 285, 280, 275, 270],
        weather_code: [1, 3, 61, 61, 3, 2, 1, 1, 1, 0, 0, 0],
        precipitation_probability: [10, 35, 80, 60, 20, 15, 10, 5, 5, 0, 0, 0],
      },
      daily: {
        time: [nowSec - 2 * 86400, nowSec - 86400],
        temperature_2m_min: [-1.2, 0.4],
        temperature_2m_max: [5.8, 6.1],
        precipitation_sum: [0, 2.4],
        snowfall_sum: [0, 0],
      },
    };
    const expectUsClimate = isUsClimateAirport(CITY.airport?.icao, Boolean(CITY.areas));
    const expectAirNow = Boolean(CITY.areas?.airnow);
    const baseCtx = mockCtx();
    const ctx = mockCtx({
      json: async (url) => {
        requestedUrls.push(url);
        if (url.includes('rcc-acis.org')) return { data: [] };
        if (url.includes('air-quality-api.open-meteo.com')) {
          return {
            current: {
              time: nowSec, us_aqi: 38, european_aqi: 24, pm2_5: 8.44, pm10: 14.81,
              ozone: 52.3, nitrogen_dioxide: 11.2, sulphur_dioxide: 2.4, carbon_monoxide: 210,
              dust: 1.2, aerosol_optical_depth: 0.084, uv_index: 2.3, uv_index_clear_sky: 2.9,
            },
            hourly: { uv_index: [0, 0.5, 2.3, 3.4, 1.1] },
          };
        }
        return forecastData;
      },
      text: async (url) => {
        requestedUrls.push(url);
        if (expectAirNow && url.includes('airnowtech.org')) return '';
        throw new Error('unexpected US AirNow S3 text fetch: ' + url);
      },
      env: (k, v, t, b) => { envCalls++; baseCtx.env(k, v, t, b); },
      getEnv: (k) => baseCtx.getEnv(k),
    });

    await forecastAdapter.poll!(ctx);
    await forecastAdapter.poll!(ctx); // unchanged -> short-circuited
    expect(envCalls).toBe(1);

    // Changing ONLY hour 5 (leaving hourly[0], length, and historyDays untouched) MUST re-emit!
    forecastData.hourly.precipitation = [...forecastData.hourly.precipitation];
    forecastData.hourly.precipitation[5] = 2.75;
    await forecastAdapter.poll!(ctx);
    expect(envCalls).toBe(2);
    expect((baseCtx.getEnv('forecast')!.value as any).hourly[5].precipMmH).toBe(2.75);

    await airAdapter.poll!(ctx);
    await airAdapter.poll!(ctx); // unchanged -> short-circuited

    expect(isUsClimateAirport('LZIB', false)).toBe(false);
    expect(isUsClimateAirport('KDCA', true)).toBe(true);
    expect(requestedUrls.some((u) => u.includes('rcc-acis.org'))).toBe(expectUsClimate);
    expect(requestedUrls.some((u) => u.includes('airnowtech.org'))).toBe(expectAirNow);
    const airUrl = requestedUrls.find((u) => u.includes('air-quality-api.open-meteo.com'))!;
    expect(airUrl).toContain('timezone=' + encodeURIComponent(CITY.tz));
    expect(airUrl).toContain('european_aqi');
    expect(envCalls).toBe(4); // 2 forecast + 1 air + 1 uv (duplicate polls short-circuited)

    const airEnv = baseCtx.getEnv('air')!.value as any;
    expect(airEnv.europeanAqi).toBe(24);
    expect(airEnv.euCategory).toBe('Fair');
    expect(airEnv.so2).toBe(2.4);
    expect(parseForecastHourly({ time: [nowSec], temperature_2m: [4.26], cloud_cover: [120] }, nowSec * 1000)[0]).toMatchObject({ tempC: 4.3, cloud: 1 });
    expect(parseOpenMeteoAir({ current: { time: nowSec, european_aqi: 15, pm2_5: 5.1 } }).airPayload.category).toBe('Good');
  });
});

describe('L28 & L29: Cached TLE propagators, scratch-vector SGP4/ephemeris math, riseSet & European launch guard', () => {
  const ISS_OMM = {
    OBJECT_NAME: 'ISS (ZARYA)',
    NORAD_CAT_ID: 25544,
    EPOCH: new Date(Date.now() - 3600e3).toISOString().slice(0, 23),
    MEAN_MOTION: 15.49812345,
    ECCENTRICITY: 0.0006703,
    INCLINATION: 51.6416,
    RA_OF_ASC_NODE: 142.8214,
    ARG_OF_PERICENTER: 84.5123,
    MEAN_ANOMALY: 275.6123,
    BSTAR: 0.000142,
  };

  it('memoizes compiled TLE/OMM propagators across poll ticks and matches scratch-vector SGP4/look to < 1e-12', () => {
    resetSatCacheForTest();
    const now = Date.now();
    const batch = Array.from({ length: 120 }, (_, i) => ({
      ...ISS_OMM,
      NORAD_CAT_ID: i === 0 ? 25544 : 40000 + i,
      OBJECT_NAME: i === 0 ? 'ISS (ZARYA)' : `STARLINK-${1000 + i}`,
      RA_OF_ASC_NODE: (142.8 + i * 2.7) % 360,
      MEAN_ANOMALY: (275.6 + i * 5.1) % 360,
    }));

    const first = compileSatellites(batch, now);
    expect(first).toHaveLength(120);
    expect(satCacheStats()).toEqual({ size: 120, hits: 0, misses: 120 });

    const second = compileSatellites(batch, now + 30_000);
    expect(second).toHaveLength(120);
    expect(second[0]).toBe(first[0]); // exact propagator closure reused
    expect(satCacheStats().hits).toBe(120);
    expect(satCacheStats().misses).toBe(120);

    const el = fromOmm(ISS_OMM);
    const prop = sgp4(el);
    const allocVec = prop(now);
    const scratchVec: Vec = { x: 0, y: 0, z: 0 };
    prop(now, scratchVec);
    expect(scratchVec.x).toBeCloseTo(allocVec.x, 12);
    expect(scratchVec.y).toBeCloseTo(allocVec.y, 12);
    expect(scratchVec.z).toBeCloseTo(allocVec.z, 12);

    const allocLook = look(allocVec, now, LAT, LON);
    const scratchLook: Look = { az: 0, el: 0, range: 0 };
    look(scratchVec, now, LAT, LON, 0.01, scratchLook);
    expect(scratchLook.az).toBeCloseTo(allocLook.az, 12);
    expect(scratchLook.el).toBeCloseTo(allocLook.el, 12);
    expect(scratchLook.range).toBeCloseTo(allocLook.range, 12);
    expect(typeof sunlit(scratchVec, now)).toBe('boolean');

    const passes = findPasses(now, first);
    expect(Array.isArray(passes)).toBe(true);
  });

  it('matches adaptive riseSet & flat Float64Array ephemeris exactly, guards US East Coast launches, and benchmarks faster', () => {
    const now = Date.UTC(2026, 11, 17, 7, 0, 0);

    // Brute-force 5-minute reference riseSet from baseline sky.ts
    const legacyRiseSet = (f: (t: number) => number, t0: number, h0: number) => {
      let rise: number | undefined, set: number | undefined, prev = f(t0) - h0;
      for (let t = t0 + 5 * 60e3; t < t0 + 26 * 3600e3 && !(rise && set); t += 5 * 60e3) {
        const cur = f(t) - h0;
        if ((prev < 0) !== (cur < 0)) {
          const x = Math.round((t - 5 * 60e3 + (5 * 60e3 * prev) / (prev - cur)) / 60e3) * 60e3;
          if (cur > 0) rise ??= x; else set ??= x;
        }
        prev = cur;
      }
      return { rise, set };
    };

    // Exact 1-minute match for Moon and all 5 naked-eye planets
    let legacyEvals = 0, optEvals = 0;
    for (const name of PLANETS) {
      const ref = legacyRiseSet((t) => { legacyEvals++; return altaz(planet(name, t), t, LAT, LON).el; }, now, -0.57);
      const opt = riseSet((t) => { optEvals++; return planetEl(name, t, LAT, LON); }, now, -0.57);
      expect(opt, name).toEqual(ref);
    }
    const refMoon = legacyRiseSet((t) => { legacyEvals++; return altaz(moon(t), t, LAT, LON).el; }, now, 0.125);
    const optMoon = riseSet((t) => { optEvals++; return moonEl(t, LAT, LON); }, now, 0.125);
    expect(optMoon).toEqual(refMoon);
    expect(optEvals).toBeLessThan(legacyEvals * 0.5);

    // Grazing culmination test (rises for only 8 minutes above horizon!)
    const grazing = (t: number) => 0.4 - (((t - (now + 37 * 60e3)) / (6 * 60e3)) ** 2) * 0.4;
    expect(riseSet(grazing, now, 0)).toEqual(legacyRiseSet(grazing, now, 0));

    // Meeus sanity checks + space.ts US Atlantic coast & Ovation prime-meridian wraparound
    expect(moonEcl(now).distKm).toBeGreaterThan(350_000);
    expect(sun(now).distKm).toBeGreaterThan(145_000_000);
    expect(isUsAtlanticCoast(48.1438, 17.1082)).toBe(false); // Bratislava is NOT on the US East Coast!
    expect(isUsAtlanticCoast(42.3601, -71.0589)).toBe(true); // Boston
    expect(isUsAtlanticCoast(38.9072, -77.0369)).toBe(true); // Washington DC

    const ov = scanOvationAurora([[359, 51, 22], [0, 51, 35], [1, 54, 48], [180, 51, 99]], 51, 0);
    expect(ov).toEqual({ overhead: 35, north: 48 });
    const kp = scanKpForecast([
      ['2026-12-17 06:00:00', '3.33', 'observed'],
      ['2026-12-17 18:00:00', '6.67', 'predicted'],
    ], now);
    expect(kp.obs?.kp).toBe(3.33);
    expect(kp.peak?.kp).toBe(6.67);

    // Micro-benchmark: Intl formatter + full sky ephemeris state
    const tf0 = performance.now();
    for (let i = 0; i < 400; i++) {
      new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Bratislava', hour: 'numeric', minute: '2-digit' }).format(now + i * 60e3);
    }
    const legacyFmtMs = performance.now() - tf0;

    const tf1 = performance.now();
    for (let i = 0; i < 400; i++) {
      clock(now + i * 60e3);
      day(now + i * 60e3);
    }
    const optFmtMs = performance.now() - tf1;
    console.log(`[bench L28 Intl clock/day 400x] legacy=${legacyFmtMs.toFixed(1)}ms -> opt=${optFmtMs.toFixed(2)}ms (${(legacyFmtMs / Math.max(0.05, optFmtMs)).toFixed(1)}x)`);
    expect(optFmtMs).toBeLessThan(legacyFmtMs);

    const ts0 = performance.now();
    for (let i = 0; i < 5; i++) {
      for (const n of PLANETS) legacyRiseSet((t) => altaz(planet(n, t), t, LAT, LON).el, now + i * 60e3, -0.57);
      legacyRiseSet((t) => altaz(moon(t), t, LAT, LON).el, now + i * 60e3, 0.125);
    }
    const legacySkyMs = performance.now() - ts0;

    const ts1 = performance.now();
    for (let i = 0; i < 5; i++) computeSkyState(now + i * 60e3);
    const optSkyMs = performance.now() - ts1;
    console.log(`[bench L29 sky riseSet 5 ticks] legacy=${legacySkyMs.toFixed(1)}ms -> opt=${optSkyMs.toFixed(1)}ms (${(legacySkyMs / Math.max(0.1, optSkyMs)).toFixed(2)}x)`);
    expect(optSkyMs).toBeLessThan(legacySkyMs);
  });
});

describe('L30: iNaturalist deduplication & 100m rounding; EMSC + GEOFON European seismic coverage', () => {
  it('deduplicates iNaturalist observations across batches, rounds coordinates to 100m/0.1°, and validates taxa', () => {
    const now = Date.UTC(2026, 11, 17, 7, 0, 0);
    expect(parseLatLon100m('48.14384,17.10826', false, BA_BOX)).toEqual({ lat: 48.144, lon: 17.108 });
    expect(parseLatLon100m('48.14384,17.10826', true, BA_BOX)).toEqual({ lat: 48.1, lon: 17.1 });
    expect(parseLatLon100m('0,0', false, { south: -1, west: -1, north: 1, east: 1 })).toBeUndefined();
    expect(validTaxon({ id: 43584, name: 'Homo sapiens' })).toBeUndefined();
    expect(validTaxon({ name: '   ' })).toBeUndefined();

    const obs = {
      id: 9001,
      quality_grade: 'research',
      time_observed_at: '2026-12-17T06:15:00Z',
      location: '48.14384,17.10826',
      obscured: false,
      taxon: { id: 1234, name: 'Alcedo atthis', preferred_common_name: 'Common Kingfisher', iconic_taxon_name: 'Aves', threatened: false },
      photos: [
        { url: 'https://static.inaturalist.org/photos/1/square.jpg', license_code: 'cc-by' },
        { url: 'https://static.inaturalist.org/photos/2/square.jpg', license_code: 'cc0' },
      ],
    };
    const obscuredObs = {
      id: 9002,
      quality_grade: 'needs_id',
      time_observed_at: '2026-12-17T05:30:00Z',
      location: '48.18891,17.04219',
      obscured: true,
      taxon: { id: 5678, name: 'Salamandra salamandra', iconic_taxon_name: 'Amphibia', threatened: true },
      photos: [],
    };

    const res = parseInaturalistResults([[obs], [obs, obscuredObs]], now, BA_BOX);
    expect(res.entities).toHaveLength(2); // duplicate id 9001 deduplicated!
    expect(res.entities[0].lat).toBe(48.144);
    expect(res.entities[0].props.image).toBe('https://static.inaturalist.org/photos/2/medium.jpg');
    expect(res.entities[1].lat).toBe(48.2);
    expect(res.entities[1].props.obscured).toBe(true);
    expect(res.groups).toEqual({ Bird: 1, Amphibian: 1 });

    // Micro-benchmark: 10,000 coordinate parses (split+map vs zero-split parseLatLon100m)
    const coords = Array.from({ length: 10000 }, (_, i) => `${(48.02 + (i % 200) * 0.001).toFixed(6)},${(16.96 + (i % 250) * 0.001).toFixed(6)}`);
    const t0 = performance.now();
    let s0 = 0;
    for (let i = 0; i < coords.length; i++) {
      const [la, lo] = String(coords[i]).split(',').map(Number);
      if (Number.isFinite(la) && la >= BA_BOX.south && la <= BA_BOX.north && lo >= BA_BOX.west && lo <= BA_BOX.east) s0 += Math.round(la * 1000) / 1000;
    }
    const legacyMs = performance.now() - t0;

    const t1 = performance.now();
    let s1 = 0;
    for (let i = 0; i < coords.length; i++) {
      const p = parseLatLon100m(coords[i], false, BA_BOX);
      if (p) s1 += p.lat;
    }
    const optMs = performance.now() - t1;
    expect(s1).toBeCloseTo(s0, 6);
    console.log(`[bench L30 iNat coords 10k] legacy=${legacyMs.toFixed(2)}ms -> opt=${optMs.toFixed(2)}ms (${(legacyMs / Math.max(0.05, optMs)).toFixed(2)}x)`);
  });

  it('normalizes EMSC regional earthquakes, deduplicates overlapping USGS+EMSC events, and parses GEOFON SK-ZST seismograph', () => {
    const now = Date.UTC(2026, 11, 17, 7, 0, 0);
    const baCenter = { lat: 48.1438, lon: 17.1082 };
    expect(isEuroMedRegion(baCenter.lat, baCenter.lon)).toBe(true);
    expect(isEuroMedRegion(42.3601, -71.0589)).toBe(false);

    const usgsQuake = {
      id: 'us7000test',
      geometry: { coordinates: [17.42, 48.55, 9.4] },
      properties: { mag: 4.1, place: '8 km NE of Dobrá Voda, Slovakia', time: now - 3600e3, type: 'earthquake', felt: 28, url: 'https://earthquake.usgs.gov/earthquakes/eventpage/us7000test' },
    };
    const emscDuplicateOfUsgs = {
      id: '20261217_0000010',
      geometry: { coordinates: [17.44, 48.56, -9.0] }, // EMSC negative elevation
      properties: { mag: 4.0, flynn_region: 'SLOVAKIA', time: new Date(now - 3600e3 + 4000).toISOString(), depth: 9.0, evtype: 'fe', source_id: '2105001' },
    };
    const emscMicroQuake = {
      id: '20261217_0000088',
      geometry: { coordinates: [16.25, 47.82, -6.5] },
      properties: { mag: 2.4, flynn_region: 'VIENNA BASIN, AUSTRIA', time: new Date(now - 1800e3).toISOString(), depth: 6.5, evtype: 'ke', source_id: '2105563' },
    };

    const events = parseEarthquakeBatches([
      { features: [usgsQuake], local: true, catalog: 'usgs' },
      { features: [emscDuplicateOfUsgs, emscMicroQuake], local: true, catalog: 'emsc' },
    ], now, baCenter, 'Bratislava');

    expect(events).toHaveLength(2); // overlapping Dobrá Voda quake deduplicated!
    expect(events[0].id).toBe('usgs-earthquakes:20261217_0000088');
    expect(events[0].place).toBe('Vienna Basin, Austria');
    expect(events[0].props.depthKm).toBe(6.5); // positive depth normalized from EMSC!
    expect(events[0].severity).toBe(1);
    expect(events[1].id).toBe('usgs-earthquakes:us7000test');
    expect(events[1].severity).toBe(2);

    // Live-probed GFZ GEOFON station format for Bratislava Železná Studnička (SK|ZST)
    const fdsnText = [
      '#Network|Station|Latitude|Longitude|Elevation|SiteName|StartTime|EndTime',
      'SK|ZST|48.1961|17.1025|250.0|Station Zelezna Studnicka, Slovakia|2004-03-17T00:00:00|',
      'SK|OLD|48.1500|17.1000|150.0|Closed Vault|1995-01-01T00:00:00|2010-01-01T00:00:00',
    ].join('\n');
    const stations = parseSeismographText([fdsnText], now);
    expect(stations).toHaveLength(1);
    expect(stations[0]).toMatchObject({
      id: 'seismographs:SK-ZST',
      label: 'Seismograph, Station Zelezna Studnicka, Slovakia',
      lat: 48.1961,
      lon: 17.1025,
      alt: 250,
      props: { network: 'Slovak National Network of Seismic Stations', station: 'ZST' },
    });
  });
});
