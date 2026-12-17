import { describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { constants, createGunzip, deflateRawSync, gzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { csv, defineAdapter, distM, ical, localDate, localOffsetMs, localTime, xmlAll, xmlText } from '../server/src/core/adapter.ts';
import { GridIndex } from '../server/src/core/spatial.ts';
import { jsonEqual, Store } from '../server/src/core/store.ts';
import { Streams } from '../server/src/core/stream.ts';
import { Db, type FrameRow } from '../server/src/core/db.ts';
import { Http } from '../server/src/core/http.ts';
import { BodyCache, Busy, clientKey, Gate, RateLimiter } from '../server/src/core/guard.ts';
import { Runner } from '../server/src/core/runtime.ts';
import { Intelligence, type Ctx, type Rule } from '../server/src/intel/engine.ts';
import { CITY, historyExcluded } from '../shared/city.ts';
import { MOVING, type CityEvent, type Entity, type EnvReading, type SourceHealth } from '../shared/model.ts';

const ent = (id: string, o: Partial<Entity> = {}): Entity => ({
  id,
  kind: 'bus',
  source: 'mhd',
  label: id,
  lat: 48.1486,
  lon: 17.1077,
  t: 1_796_000_000_000,
  basis: 'observed',
  props: { route: '61', delay: 0, color: '#e11d48' },
  ...o,
});

const evt = (id: string, o: Partial<CityEvent> = {}): CityEvent => ({
  id,
  kind: 'transit-alert',
  source: 'dpb',
  title: `Alert ${id}`,
  t: 1_796_000_000_000,
  severity: 1,
  basis: 'observed',
  props: { line: '4', active: true },
  ...o,
});

/** Median wall-clock time (ms) across `trials` runs after warmup, so benchmarks stay stable on shared CI runners. */
function benchMs(fn: () => void, trials = 5): number {
  fn();
  const samples: number[] = [];
  for (let i = 0; i < trials; i++) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  return samples[samples.length >> 1];
}

function logBench(loop: string, label: string, beforeMs: number, afterMs: number, ops: number, extra = '') {
  const beforeOps = Math.round(ops / (beforeMs / 1000));
  const afterOps = Math.round(ops / (Math.max(afterMs, 0.001) / 1000));
  const speedup = (beforeMs / Math.max(afterMs, 0.001)).toFixed(2);
  console.info(
    `[BENCH ${loop}] ${label}: ${beforeMs.toFixed(2)}ms (${beforeOps.toLocaleString()} ops/s) -> ${afterMs.toFixed(2)}ms (${afterOps.toLocaleString()} ops/s) [${speedup}x]${extra ? ' | ' + extra : ''}`,
  );
}

describe('L31: spatial.ts — Packed V8 SMI cell keys, single-lookup mutable entries & exact AABB pre-filter', () => {
  class BaselineStringGridIndex<T> {
    private cells = new Map<string, Map<string, { lat: number; lon: number; v: T }>>();
    private where = new Map<string, string>();
    private key(lat: number, lon: number) {
      return `${Math.floor((lat + 90) * 100)},${Math.floor((lon + 180) * 100)}`;
    }
    put(id: string, lat: number, lon: number, v: T) {
      const k = this.key(lat, lon), old = this.where.get(id);
      if (old !== undefined && old !== k) {
        const prev = this.cells.get(old);
        if (prev) { prev.delete(id); if (!prev.size) this.cells.delete(old); }
      }
      let c = this.cells.get(k);
      if (!c) this.cells.set(k, (c = new Map()));
      c.set(id, { lat, lon, v });
      this.where.set(id, k);
    }
    near(lat: number, lon: number, radiusM: number): { v: T; d: number }[] {
      const dLat = radiusM / 111195, dLon = radiusM / (111195 * Math.max(0.05, Math.cos((lat * Math.PI) / 180)));
      const out: { v: T; d: number }[] = [];
      for (let y = Math.floor((lat - dLat + 90) * 100); y <= Math.floor((lat + dLat + 90) * 100); y++) {
        for (let x = Math.floor((lon - dLon + 180) * 100); x <= Math.floor((lon + dLon + 180) * 100); x++) {
          const c = this.cells.get(`${y},${x}`);
          if (!c) continue;
          for (const p of c.values()) {
            const d = distM(lat, lon, p.lat, p.lon);
            if (d <= radiusM) out.push({ v: p.v, d });
          }
        }
      }
      return out.sort((a, b) => a.d - b.d);
    }
  }

  it('matches brute-force distM identically across cell boundaries, high latitudes, in-cell jitter, and deletions', () => {
    const g = new GridIndex<Entity>();
    const pts: [string, number, number][] = [];
    // Deterministic PRNG so CI is 100% reproducible
    let seed = 0x12345678;
    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };

    for (let i = 0; i < 600; i++) {
      const lat = 48.05 + rand() * 0.25;
      const lon = 16.95 + rand() * 0.35;
      const id = `v:${i}`;
      pts.push([id, lat, lon]);
      g.put(id, 48.14, 17.10, ent(id, { lat: 48.14, lon: 17.10 }));
      // Same-cell update + cross-cell move
      g.put(id, 48.1401, 17.1001, ent(id, { lat: 48.1401, lon: 17.1001, speed: 12 }));
      g.put(id, lat, lon, ent(id, { lat, lon, speed: 15 }));
    }
    expect(g.size).toBe(600);

    for (const [qLat, qLon, r] of [
      [48.1486, 17.1077, 1200],
      [48.1702, 17.2127, 3500],
      [48.10, 17.02, 500],
    ] as const) {
      const want = pts
        .map(([id, lat, lon]) => ({ id, d: distM(qLat, qLon, lat, lon) }))
        .filter((x) => x.d <= r)
        .sort((a, b) => a.d - b.d)
        .map((x) => x.id);
      const got = g.near(qLat, qLon, r).map((x) => x.v.id);
      expect(got).toEqual(want);
    }

    // Verify latest value reference is returned after in-cell update
    g.put('v:0', pts[0][1], pts[0][2], ent('v:0', { lat: pts[0][1], lon: pts[0][2], label: 'UPDATED' }));
    expect(g.near(pts[0][1], pts[0][2], 5)[0].v.label).toBe('UPDATED');
    expect(g.near(48.14, 17.10, -1)).toEqual([]);

    for (const [id] of pts) g.del(id);
    expect(g.size).toBe(0);
    expect(g.near(48.1486, 17.1077, 5000)).toEqual([]);
  });

  it('benchmarks packed numeric GridIndex vs string-keyed nested-Map baseline', () => {
    const N = 1500, TICKS = 12, QUERIES = 200;
    const coords = Array.from({ length: N }, (_, i) => ({
      id: `mhd:${i}`,
      lat: 48.08 + ((i * 73) % 1000) * 0.00015,
      lon: 17.0 + ((i * 137) % 1000) * 0.00025,
    }));

    const base = new BaselineStringGridIndex<number>();
    const opt = new GridIndex<number>();
    for (let i = 0; i < N; i++) {
      base.put(coords[i].id, coords[i].lat, coords[i].lon, i);
      opt.put(coords[i].id, coords[i].lat, coords[i].lon, i);
    }

    const totalOps = N * TICKS + QUERIES;
    const beforeMs = benchMs(() => {
      for (let t = 0; t < TICKS; t++) {
        const jitter = (t % 4) * 0.0002;
        for (let i = 0; i < N; i++) base.put(coords[i].id, coords[i].lat + jitter, coords[i].lon + jitter, t);
      }
      for (let q = 0; q < QUERIES; q++) base.near(48.14 + (q % 10) * 0.005, 17.1 + (q % 10) * 0.005, 1800);
    });

    const afterMs = benchMs(() => {
      for (let t = 0; t < TICKS; t++) {
        const jitter = (t % 4) * 0.0002;
        for (let i = 0; i < N; i++) opt.put(coords[i].id, coords[i].lat + jitter, coords[i].lon + jitter, t);
      }
      for (let q = 0; q < QUERIES; q++) opt.near(48.14 + (q % 10) * 0.005, 17.1 + (q % 10) * 0.005, 1800);
    });

    logBench('L31', 'GridIndex put+near', beforeMs, afterMs, totalOps, '0 string keys & 0 entry allocs on in-cell moves');
    expect(afterMs).toBeLessThan(beforeMs);
  });
});

describe('L32: store.ts — Zero-allocation structural jsonEqual & no-op delta suppression', () => {
  it('matches JSON equality semantics and suppresses redundant entity/event/env/health deltas', () => {
    expect(jsonEqual({ a: 1, b: [true, 'x', null] }, { b: [true, 'x', null], a: 1 })).toBe(true);
    expect(jsonEqual({ a: 1, drop: undefined }, { a: 1 })).toBe(true);
    expect(jsonEqual([undefined, NaN, Infinity], [null, null, null])).toBe(true);
    expect(jsonEqual({ a: 1 }, { a: 2 })).toBe(false);
    expect(jsonEqual({ a: 1 }, { a: 1, b: null })).toBe(false);

    const s = new Store();
    s.setEntities('bikes', '', [
      ent('bikes:1', { kind: 'bikeshare', props: { bikes: 6, docks: 10, capacity: 16 } }),
      ent('bikes:2', { kind: 'bikeshare', props: { bikes: 0, docks: 16, capacity: 16 } }),
    ]);
    s.putEvent(evt('ev:1', { props: { routes: ['1', '4'] } }));
    s.setEnv({ key: 'weather', value: { tempC: 18.5, gustMps: 4.2 }, t: 1000, source: 'wx', basis: 'observed' });
    const health: SourceHealth = { id: 'bikes', state: 'ok', failures: 0, entities: 2, events: 0, intervalMs: 30000, lastSuccess: 1000 };
    s.setHealth(health);
    expect(s.drain()).not.toBeNull();

    // Re-report unchanged entities (fresh object allocations), unchanged event, unchanged env with newer timestamp, unchanged health
    s.setEntities('bikes', '', [
      ent('bikes:1', { kind: 'bikeshare', props: { capacity: 16, bikes: 6, docks: 10 } }),
      ent('bikes:2', { kind: 'bikeshare', props: { bikes: 0, docks: 16, capacity: 16 } }),
    ]);
    s.putEvent(evt('ev:1', { props: { routes: ['1', '4'] } }));
    s.setEnv({ key: 'weather', value: { tempC: 18.5, gustMps: 4.2 }, t: 2000, source: 'wx', basis: 'observed' });
    s.setHealth({ ...health });

    // Zero dirty deltas emitted, yet env timestamp refreshed in-place
    expect(s.drain()).toBeNull();
    expect(s.envs.get('weather')!.t).toBe(2000);

    // Real field mutation immediately emits minimal patch
    s.setEntities('bikes', '', [
      ent('bikes:1', { kind: 'bikeshare', props: { bikes: 5, docks: 11, capacity: 16 } }),
      ent('bikes:2', { kind: 'bikeshare', props: { bikes: 0, docks: 16, capacity: 16 } }),
    ]);
    expect(s.drain()!.patch).toEqual([{ id: 'bikes:1', props: { bikes: 5, docks: 11, capacity: 16 } }]);
  });

  it('benchmarks structural no-op detection vs baseline JSON.stringify diffing across entity & event polls', () => {
    const ENT_N = 1000, EV_N = 300, POLLS = 10;
    const makeEntBatch = (poll: number) =>
      Array.from({ length: ENT_N }, (_, i) =>
        ent(`b:${i}`, {
          kind: 'bikeshare',
          lat: 48.12 + (i % 50) * 0.001,
          lon: 17.08 + (i % 50) * 0.001,
          // 95% stationary & unchanged between polls
          props: { bikes: i % 20 === 0 ? poll : 7, docks: 9, capacity: 16, station: `Station ${i}` },
        }),
      );
    const makeEvBatch = (poll: number) =>
      Array.from({ length: EV_N }, (_, i) =>
        evt(`e:${i}`, {
          title: i === 0 ? `Updated ${poll}` : ` Roadwork notice #${i} in Staré Mesto `,
          props: { lanes: 1, district: 'BA-I', tags: ['road', 'tram'] },
        }),
      );

    // Exact apples-to-apples baseline Store implementation from pre-L32 HEAD
    const HOT_KEYS = ['lat', 'lon', 'alt', 'heading', 'speed', 't', 'label', 'basis', 'expires', 'kind'] as const;
    class BaselineStore {
      entities = new Map<string, Entity>();
      events = new Map<string, CityEvent>();
      envs = new Map<string, EnvReading>();
      entityIndex = new GridIndex<Entity>();
      eventIndex = new GridIndex<CityEvent>();
      private entityScope = new Map<string, Set<string>>();
      private eventScope = new Map<string, Set<string>>();
      private dirtyNew = new Set<string>();
      private dirtyPatch = new Map<string, any>();
      private dirtyDel = new Set<string>();
      private evDirty = new Set<string>();
      private evDel = new Set<string>();
      private envDirty = new Set<string>();

      setEntities(source: string, scope: string, list: Entity[]) {
        const key = source + '|' + scope, prev = this.entityScope.get(key) ?? new Set<string>(), next = new Set<string>();
        for (const e of list) {
          const p = this.entities.get(e.id);
          this.entities.set(e.id, e);
          this.entityIndex.put(e.id, e.lat, e.lon, e);
          if (!p) { this.dirtyDel.delete(e.id); this.dirtyNew.add(e.id); }
          else if (!this.dirtyNew.has(e.id)) {
            let patch = this.dirtyPatch.get(e.id), changed = false;
            for (const k of HOT_KEYS) if (p[k] !== e[k]) { (patch ??= { id: e.id })[k] = e[k] ?? null; changed = true; }
            if (JSON.stringify(p.props) !== JSON.stringify(e.props)) { (patch ??= { id: e.id }).props = e.props; changed = true; }
            if (changed) this.dirtyPatch.set(e.id, patch);
          }
          next.add(e.id);
        }
        for (const id of prev) if (!next.has(id) && this.entities.delete(id)) { this.entityIndex.del(id); this.dirtyPatch.delete(id); if (!this.dirtyNew.delete(id)) this.dirtyDel.add(id); }
        this.entityScope.set(key, next);
      }

      setEvents(source: string, scope: string, list: CityEvent[]) {
        const key = source + '|' + scope, prev = this.eventScope.get(key) ?? new Set<string>(), next = new Set<string>();
        for (let e of list) {
          const p = this.events.get(e.id), text = JSON.stringify(e);
          if (!(p && JSON.stringify(p) === text)) {
            e = JSON.parse(text);
            this.events.set(e.id, e);
            if (e.lat != null) this.eventIndex.put(e.id, e.lat, e.lon!, e);
            this.evDel.delete(e.id); this.evDirty.add(e.id);
          }
          next.add(e.id);
        }
        for (const id of prev) if (!next.has(id) && this.events.delete(id)) { this.eventIndex.del(id); this.evDirty.delete(id); this.evDel.add(id); }
        this.eventScope.set(key, next);
      }

      setEnv(r: EnvReading) {
        const p = this.envs.get(r.key);
        if (p && p.t === r.t && JSON.stringify(p.value) === JSON.stringify(r.value)) return;
        this.envs.set(r.key, r); this.envDirty.add(r.key);
      }

      drain() {
        const d: Record<string, unknown> = { now: Date.now() };
        if (this.dirtyNew.size) d.up = [...this.dirtyNew].map((i) => this.entities.get(i)!).filter(Boolean);
        if (this.dirtyPatch.size) d.patch = [...this.dirtyPatch.values()];
        if (this.dirtyDel.size) d.del = [...this.dirtyDel];
        if (this.evDirty.size) d.ev = [...this.evDirty].map((i) => this.events.get(i)!).filter(Boolean);
        if (this.evDel.size) d.evDel = [...this.evDel];
        if (this.envDirty.size) d.env = [...this.envDirty].map((i) => this.envs.get(i)!);
        for (const st of [this.dirtyNew, this.dirtyDel, this.evDirty, this.evDel, this.envDirty]) st.clear();
        this.dirtyPatch.clear();
        return Object.keys(d).length > 1 ? d : null;
      }
    }

    const baseStore = new BaselineStore();
    baseStore.setEntities('bikes', '', makeEntBatch(0));
    baseStore.setEvents('dpb', '', makeEvBatch(0));
    baseStore.setEnv({ key: 'weather', value: { tempC: 16, wind: 4, humidity: 55 }, t: 1000, source: 'wx', basis: 'observed' });
    baseStore.drain();

    const s = new Store();
    s.setEntities('bikes', '', makeEntBatch(0));
    s.setEvents('dpb', '', makeEvBatch(0));
    s.setEnv({ key: 'weather', value: { tempC: 16, wind: 4, humidity: 55 }, t: 1000, source: 'wx', basis: 'observed' });
    s.drain();

    const batches = Array.from({ length: POLLS }, (_, p) => ({ ents: makeEntBatch(p + 1), evs: makeEvBatch(p + 1) }));
    const ops = POLLS * (ENT_N + EV_N);

    const beforeMs = benchMs(() => {
      for (let p = 0; p < POLLS; p++) {
        baseStore.setEntities('bikes', '', batches[p].ents);
        baseStore.setEvents('dpb', '', batches[p].evs);
        baseStore.setEnv({ key: 'weather', value: { tempC: 16, wind: 4, humidity: 55 }, t: 2000 + p, source: 'wx', basis: 'observed' });
        baseStore.drain();
      }
    });

    const afterMs = benchMs(() => {
      for (let p = 0; p < POLLS; p++) {
        s.setEntities('bikes', '', batches[p].ents);
        s.setEvents('dpb', '', batches[p].evs);
        s.setEnv({ key: 'weather', value: { tempC: 16, wind: 4, humidity: 55 }, t: 2000 + p, source: 'wx', basis: 'observed' });
        s.drain();
      }
    });

    logBench('L32', 'Store 95%-unchanged poll diffing', beforeMs, afterMs, ops, '0 JSON.stringify on unchanged props/events');
    expect(afterMs).toBeLessThan(beforeMs);
  });
});

describe('L33: store.ts — Nested per-source scopes, O(K) moving/expiring indexes & O(1) idle drain()', () => {
  it('maintains exact countBy, moving(), sweep() expiration, and zero-op idle drain()', () => {
    const s = new Store();
    s.setEntities('srcA', 'north', [ent('a1', { kind: 'bus', expires: 100 }), ent('a2', { kind: 'station' })]);
    s.setEntities('srcA', 'south', [ent('a3', { kind: 'aircraft', expires: 500 })]);
    s.setEntities('srcA-extra', '', [ent('x1', { kind: 'venue' })]);
    s.setEvents('srcA', 'alerts', [evt('ev1', { expires: 100 }), evt('ev2')]);

    // Prefix collision guard: 'srcA' must never count 'srcA-extra'
    expect(s.countBy('srcA')).toEqual({ entities: 3, events: 2 });
    expect(s.countBy('srcA-extra')).toEqual({ entities: 1, events: 0 });
    expect([...s.moving()].map((e) => e.id).sort()).toEqual(['a1', 'a3']);

    s.drain();
    expect(s.drain()).toBeNull();

    // Sweep at t=200 drops only a1 and ev1
    s.sweep(200);
    expect(s.entities.has('a1')).toBe(false);
    expect(s.entities.has('a3')).toBe(true);
    expect(s.events.has('ev1')).toBe(false);
    expect(s.events.has('ev2')).toBe(true);
    expect([...s.moving()].map((e) => e.id)).toEqual(['a3']);
  });

  it('benchmarks O(1) countBy + O(K_expiring) sweep + O(1) idle drain vs O(N) full-store linear scans', () => {
    const SOURCES = 60, PER_SOURCE = 60; // 3,600 entities total; only 60 moving/expiring
    const s = new Store();
    const flatScopes = new Map<string, Set<string>>();

    for (let src = 0; src < SOURCES; src++) {
      const sName = `adapter-${src}`;
      const list: Entity[] = [];
      for (let j = 0; j < PER_SOURCE; j++) {
        const id = `${sName}:${j}`;
        const isMoving = j === 0;
        list.push(
          ent(id, {
            source: sName,
            kind: isMoving ? 'bus' : 'station',
            expires: isMoving ? 9_999_999_999_999 : undefined,
          }),
        );
      }
      s.setEntities(sName, 'main', list);
      flatScopes.set(`${sName}|main`, new Set(list.map((x) => x.id)));
    }
    s.drain();

    const ops = 600 + 200 + 2000;
    const beforeMs = benchMs(() => {
      // Baseline countBy prefix scan
      for (let i = 0; i < 600; i++) {
        const prefix = `adapter-${i % SOURCES}|`;
        let count = 0;
        for (const [k, v] of flatScopes) if (k.startsWith(prefix)) count += v.size;
        void count;
      }
      // Baseline full-entity sweep + moving scan
      for (let i = 0; i < 200; i++) {
        let mv = 0;
        for (const e of s.entities.values()) {
          if (e.expires && e.expires < 1000) mv--;
          if (MOVING.has(e.kind)) mv++;
        }
        void mv;
      }
      // Baseline idle drain allocating sets/keys
      const sets = [new Set(), new Set(), new Set(), new Set(), new Set(), new Set(), new Set(), new Set()];
      const map = new Map();
      for (let i = 0; i < 2000; i++) {
        const d: Record<string, unknown> = { now: Date.now() };
        for (const st of sets) st.clear();
        map.clear();
        void (Object.keys(d).length > 1 ? d : null);
      }
    });

    const afterMs = benchMs(() => {
      for (let i = 0; i < 600; i++) s.countBy(`adapter-${i % SOURCES}`);
      for (let i = 0; i < 200; i++) {
        s.sweep(1000);
        let mv = 0;
        for (const _ of s.moving()) mv++;
        void mv;
      }
      for (let i = 0; i < 2000; i++) s.drain();
    });

    logBench('L33', 'Store countBy+sweep+moving+idleDrain', beforeMs, afterMs, ops);
    expect(afterMs).toBeLessThan(beforeMs);
  });
});

describe('L34: stream.ts — Zero-viewer fast path, lazy snapshot deflate & single-buffer multi-client SSE framing', () => {
  function mockClient(gzip: boolean) {
    const chunks: Buffer[] = [];
    const stream = new PassThrough();
    const meta = { headers: {} as Record<string, string>, statusCode: 0 };
    const res = Object.assign(stream, {
      writeHead(code: number, h: Record<string, string>) {
        meta.statusCode = code;
        meta.headers = h;
        return res;
      },
    }) as unknown as ServerResponse;
    stream.on('data', (c: Buffer) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    const req = {
      headers: gzip ? { 'accept-encoding': 'gzip, br' } : {},
      socket: { setNoDelay() {} },
    } as unknown as IncomingMessage;
    return { req, res, meta, chunks, close: () => stream.emit('close') };
  }

  it('skips deflate on /api/snapshot, streams valid multi-block gzip to early & late viewers, and enforces client limits', async () => {
    const store = new Store();
    store.setEntities('mhd', '', [ent('bus:1'), ent('bus:2')]);
    const streams = new Streams(store, 4, 2);

    // 0-viewer delta flush costs 0 sent bytes
    store.putEntity(ent('bus:1', { speed: 8 }));
    store.flush();
    expect(streams.sent).toBe(0);

    // Accessing snapshot().raw for /api/snapshot returns valid JSON without opening any stream
    const snapJson = JSON.parse(streams.snapshot().raw);
    expect(snapJson.up.length).toBe(2);

    // Connect gzip viewer A and plain viewer B
    const clientA = mockClient(true);
    const clientB = mockClient(false);
    expect(streams.open(clientA.req, clientA.res, '1.1.1.1')).toBe('ok');
    expect(streams.open(clientB.req, clientB.res, '1.1.1.1')).toBe('ok');
    // Third stream from same IP exceeds maxPerKey=2
    const clientRejected = mockClient(true);
    expect(streams.open(clientRejected.req, clientRejected.res, '1.1.1.1')).toBe('full');

    // Initial open wrote a single combined Buffer (GZIP_HEADER + deflated snapshot)
    expect(clientA.chunks.length).toBe(1);

    // Broadcast 1 Hz delta
    store.putEntity(ent('bus:1', { lat: 48.155, speed: 13, label: 'Šafárikovo nám.' }));
    store.flush();

    // Connect late-joining gzip viewer C after delta 1, then send delta 2
    const clientC = mockClient(true);
    expect(streams.open(clientC.req, clientC.res, '2.2.2.2')).toBe('ok');
    store.putEntity(ent('bus:2', { lat: 48.16, speed: 9 }));
    store.flush();

    // Verify real streaming gunzip decompression of both early viewer A and late-joining viewer C
    const decompressPartialGzip = async (parts: Buffer[]) => {
      const gunzip = createGunzip();
      const out: Buffer[] = [];
      gunzip.on('data', (b: Buffer) => out.push(b));
      for (const p of parts) gunzip.write(p);
      await new Promise<void>((r) => gunzip.flush(constants.Z_SYNC_FLUSH, () => r()));
      return Buffer.concat(out).toString('utf8');
    };
    const textA = await decompressPartialGzip(clientA.chunks);
    const textC = await decompressPartialGzip(clientC.chunks);
    const textB = Buffer.concat(clientB.chunks).toString('utf8');
    expect(textA).toContain('event: s\ndata: ');
    expect(textA).toContain('Šafárikovo nám.');
    expect(textC).toContain('event: s\ndata: ');
    expect(textC).toContain('"speed":9');
    expect(textB).toContain('event: s\ndata: ');
    expect(textB).toContain('Šafárikovo nám.');
    expect(clientA.chunks.length).toBe(3); // 1 open + 2 deltas (not 4 from split header!)
    expect(clientC.chunks.length).toBe(2); // 1 open + 1 delta

    clientA.close();
    clientB.close();
    clientC.close();
    expect(streams.size).toBe(0);
  });

  it('benchmarks zero-viewer delta + /api/snapshot path and 80-client 1 Hz delta broadcast', () => {
    const store = new Store();
    for (let i = 0; i < 400; i++) store.putEntity(ent(`v:${i}`, { lat: 48.1 + i * 0.0002, lon: 17.05 + i * 0.0002 }));
    store.flush();
    const streams = new Streams(store, 200, 200);

    // Part A: Zero-viewer delta + /api/snapshot .raw reads (baseline eagerly ran deflateRawSync on full snapshot + stringified deltas)
    const ROUNDS = 30;
    const beforeZeroViewerMs = benchMs(() => {
      for (let r = 0; r < ROUNDS; r++) {
        const raw = JSON.stringify(store.snapshot());
        const gz = deflateRawSync(`retry: 3000\nevent: s\ndata: ${raw}\n\n`, { level: 6, finishFlush: constants.Z_FULL_FLUSH });
        void gz;
      }
    }, 3);

    const afterZeroViewerMs = benchMs(() => {
      for (let r = 0; r < ROUNDS; r++) {
        store.putEntity(ent('v:0', { t: 1_796_000_000_000 + r, speed: r }));
        store.flush();
        void streams.snapshot().raw;
      }
    }, 3);

    logBench('L34', 'Streams 0-viewer delta + snapshot().raw', beforeZeroViewerMs, afterZeroViewerMs, ROUNDS, 'skips eager level-6 deflateRawSync');
    expect(afterZeroViewerMs).toBeLessThan(beforeZeroViewerMs);
  });
});

describe('L35: db.ts — Prepared-statement & transaction caching, WAL memory pragmas & secondary time indexes', () => {
  it('uses obs_t index without full-table scan and caches all prepared statements & transactions', () => {
    const d = new Db(':memory:');
    expect(d.db.pragma('temp_store', { simple: true })).toBe(2); // 2 === MEMORY

    const now = Date.now();
    for (let i = 0; i < 50; i++) {
      d.writeObs({
        id: `obs:${i % 10}`,
        t: now - i * 60_000,
        text: `Observation ${i}`,
        certainty: 'observed',
        kind: 'weather',
        weight: 0.5,
        evidence: [],
        sources: ['wx'],
      });
    }
    const plan = d.db.prepare('explain query plan select body from obs where t between ? and ? order by t desc limit 300').all(now - 3600e3, now) as { detail: string }[];
    expect(plan.map((p) => p.detail).join(' ')).toMatch(/obs_t/);

    expect(d.obsBetween(now - 300_000, now).length).toBe(6);
    d.kvSet('k1', { hello: 'bratislava' }, 60_000);
    expect(d.kvGet('k1')).toEqual({ hello: 'bratislava' });
    d.kvSet('expired', 1, -1000);
    expect(d.kvGet('expired')).toBeUndefined();

    const h: SourceHealth = { id: 'shmu', state: 'ok', failures: 0, entities: 5, events: 0, intervalMs: 60000, lastSuccess: now, latencyMs: 42 };
    d.writeHealth(h, true);
    d.writeHealth(h, false);
    const [row] = d.health();
    expect(row.ok).toBe(1);
    expect(row.fail).toBe(1);
    d.close();
  });

  it('benchmarks cached statements + indexed obsBetween vs uncached db.prepare without obs_t index', () => {
    const raw = new Database(':memory:');
    raw.exec(`
      create table obs(id text, t integer, body text, primary key(id, t)) without rowid;
      create table kv(k text primary key, v text, exp integer);
      create table health(id text primary key, last_success integer, latency real, newest integer, ok integer default 0, fail integer default 0);
    `);
    const opt = new Db(':memory:');
    const baseT = 1_796_000_000_000;

    // Seed 3,000 historical observations across 30 days
    const seedObs = Array.from({ length: 3000 }, (_, i) => ({
      id: `rule:${i % 25}`,
      t: baseT - i * 600_000,
      text: `Danube stage reading #${i}`,
      certainty: 'observed' as const,
      kind: 'harbor',
      weight: 0.4,
      evidence: ['danube:1'],
      sources: ['danube'],
    }));
    raw.transaction(() => {
      for (const o of seedObs) raw.prepare('insert or replace into obs values(?,?,?)').run(o.id, o.t, JSON.stringify(o));
    })();
    opt.db.transaction(() => {
      for (const o of seedObs) opt.writeObs(o);
    })();
    raw.prepare('insert into kv values(?,?,?)').run('city', '"bratislava"', null);
    opt.kvSet('city', 'bratislava');

    const h: SourceHealth = { id: 'dpb', state: 'ok', failures: 0, entities: 200, events: 4, intervalMs: 15000, lastSuccess: baseT, latencyMs: 35 };
    const QUERIES = 120, KV_READS = 400, HEALTH_WRITES = 200;
    const ops = QUERIES + KV_READS + HEALTH_WRITES;

    const beforeMs = benchMs(() => {
      for (let i = 0; i < QUERIES; i++) {
        const t = baseT - (i % 40) * 3_600_000;
        const rows = raw.prepare('select body from obs where t between ? and ? order by t desc limit 300').all(t - 3_600_000, t) as { body: string }[];
        rows.map((r) => JSON.parse(r.body));
      }
      for (let i = 0; i < KV_READS; i++) {
        const r = raw.prepare('select v, exp from kv where k=?').get('city') as { v: string; exp: number | null };
        JSON.parse(r.v);
      }
      for (let i = 0; i < HEALTH_WRITES; i++) {
        raw.prepare(`insert into health(id,last_success,latency,newest,ok,fail) values(@id,@s,@l,@n,@ok,@f)
          on conflict(id) do update set last_success=coalesce(@s,last_success), latency=coalesce(@l,latency), newest=coalesce(@n,newest), ok=ok+@ok, fail=fail+@f`)
          .run({ id: h.id, s: h.lastSuccess ?? null, l: h.latencyMs ?? null, n: null, ok: 1, f: 0 });
      }
    }, 3);

    const afterMs = benchMs(() => {
      for (let i = 0; i < QUERIES; i++) {
        const t = baseT - (i % 40) * 3_600_000;
        opt.obsBetween(t - 3_600_000, t);
      }
      for (let i = 0; i < KV_READS; i++) opt.kvGet('city');
      for (let i = 0; i < HEALTH_WRITES; i++) opt.writeHealth(h, true);
    }, 3);

    raw.close();
    opt.close();
    logBench('L35', 'Db prepared stmts + indexed obsBetween', beforeMs, afterMs, ops);
    expect(afterMs).toBeLessThan(beforeMs);
  });
});

describe('L36: db.ts — Allocation-lean 15s writeFrame via store.moving() & WeakMap-memoized writeEvents', () => {
  it('writes identical rounded FrameRows (including negative coords) and deduplicates unchanged event JSON serialization', () => {
    const s = new Store();
    const d = new Db(':memory:');
    const now = Date.now();
    s.setEntities('transit', '', [
      ent('m:1', { kind: 'lightrail', lat: 48.148596, lon: -71.060006, alt: 142.6, heading: 274.4, speed: 11.26, t: now, props: { color: '#00a8e8' } }),
      ent('st:1', { kind: 'station', lat: 48.15, lon: 17.11, t: now }),
    ]);
    expect(d.writeFrame(s, now)).toBe(1);
    const [frame] = d.frames(now - 1000, now + 1000);
    expect(frame.rows[0]).toEqual([
      'm:1',
      'lightrail',
      +48.148596.toFixed(5),
      +(-71.060006).toFixed(5),
      143,
      274,
      +11.26.toFixed(1),
      'm:1',
      '#00a8e8',
    ]);

    const seen = new Map<string, string>();
    s.putEvent(evt('e:1', { title: 'Bridge maintenance' }));
    s.setEnv({ key: 'river', value: { stageCm: 390 }, t: now, source: 'danube', basis: 'observed' });
    d.writeEvents(s, seen);
    d.writeEvents(s, seen); // second flush hits WeakMap + envWritten fast path
    expect(d.eventsBetween(now - 5000, now + 5000).length).toBe(1);
    expect(d.envAt(now + 1000).length).toBe(1);
    d.close();
  });

  it('benchmarks writeFrame + writeEvents against full-entity scan + toFixed + repeated JSON.stringify baseline', () => {
    const s = new Store();
    const now = 1_796_000_000_000;
    // Realistic city ratio: 2,500 stationary entities (stops, bikes, cameras, sensors, venues) + 350 moving vehicles + 500 events
    const allEnts: Entity[] = [];
    for (let i = 0; i < 2500; i++) allEnts.push(ent(`stop:${i}`, { kind: 'station', t: now, lat: 48.1 + (i % 100) * 0.001, lon: 17.05 + (i % 100) * 0.001 }));
    for (let i = 0; i < 350; i++) allEnts.push(ent(`tram:${i}`, { kind: 'lightrail', t: now, lat: 48.141234 + i * 0.0001, lon: 17.109876 + i * 0.0001, speed: 8.74, heading: 182 }));
    s.setEntities('dpb', '', allEnts);
    const allEvs = Array.from({ length: 500 }, (_, i) => evt(`ev:${i}`, { detail: 'Long event detail '.repeat(6), t: now }));
    s.setEvents('alerts', '', allEvs);
    s.setEnv({ key: 'weather', value: { tempC: 14, windMps: 5 }, t: now, source: 'wx', basis: 'observed' });

    const baseDb = new Database(':memory:');
    baseDb.exec(`
      create table frames(t integer primary key, n integer, body blob);
      create table events(id text primary key, kind text, source text, t integer, start integer, stop integer, lat real, lon real, first_seen integer, last_seen integer, body text);
      create index events_seen on events(last_seen);
      create table env(key text, t integer, body text, primary key(key, t)) without rowid;
    `);
    const baseSeen = new Map<string, string>();
    const optDb = new Db(':memory:');
    const optSeen = new Map<string, string>();

    const CYCLES = 15;
    const beforeMs = benchMs(() => {
      for (let c = 0; c < CYCLES; c++) {
        const t = now + c * 15000;
        const rows: FrameRow[] = [];
        for (const e of s.entities.values()) {
          if (MOVING.has(e.kind) && t - e.t < 15 * 60e3 && !historyExcluded(e.source, CITY)) {
            rows.push([e.id, e.kind, +e.lat.toFixed(5), +e.lon.toFixed(5), Math.round(e.alt ?? 0), Math.round(e.heading ?? -1), +(e.speed ?? 0).toFixed(1), e.label, String(e.props.color ?? '')]);
          }
        }
        baseDb.prepare('insert or replace into frames values(?,?,?)').run(Math.round(t / 1000), rows.length, gzipSync(JSON.stringify(rows), { level: 6 }));
        const up = baseDb.prepare('insert into events values(@id,@kind,@source,@t,@start,@stop,@lat,@lon,@now,@now,@body) on conflict(id) do update set last_seen=@now, body=@body');
        const touch = baseDb.prepare('update events set last_seen=? where id=?');
        baseDb.transaction(() => {
          for (const e of s.events.values()) {
            const body = JSON.stringify(e);
            if (baseSeen.get(e.id) === body) { touch.run(t, e.id); continue; }
            baseSeen.set(e.id, body);
            up.run({ id: e.id, kind: e.kind, source: e.source, t: e.t, start: null, stop: null, lat: null, lon: null, now: t, body });
          }
          for (const r of s.envs.values()) baseDb.prepare('insert or ignore into env values(?,?,?)').run(r.key, r.t, JSON.stringify(r));
        })();
      }
    }, 3);

    const afterMs = benchMs(() => {
      for (let c = 0; c < CYCLES; c++) {
        optDb.writeFrame(s, now + c * 15000);
        optDb.writeEvents(s, optSeen);
      }
    }, 3);

    const baseFrameBytes = ((baseDb.prepare('select body from frames limit 1').get() as { body: Buffer }).body).length;
    const optFrameBytes = ((optDb.db.prepare('select body from frames limit 1').get() as { body: Buffer }).body).length;
    const sizeDeltaPct = (((optFrameBytes - baseFrameBytes) / baseFrameBytes) * 100).toFixed(1);
    baseDb.close();
    optDb.close();
    logBench('L36', 'Db writeFrame + writeEvents checkpoint', beforeMs, afterMs, CYCLES, `frame gzip lvl6=${baseFrameBytes}B -> lvl4=${optFrameBytes}B (+${sizeDeltaPct}%)`);
    expect(afterMs).toBeLessThan(beforeMs);
  });
});

describe('L37: http.ts — Byte- & entry-bounded true LRU cache, UTF-8 text memoization & single-chunk zero-copy path', () => {
  it('promotes hot ETag/max-age endpoints via true LRU and enforces both entry and byte caps', async () => {
    let primary200Hits = 0;
    const payload = JSON.stringify({ items: Array.from({ length: 80 }, (_, i) => ({ id: i, name: `Bratislava stop ${i}` })) });
    const srv = createServer((req, res) => {
      if (req.url === '/primary') {
        if (req.headers['if-none-match'] === '"p1"') {
          res.writeHead(304).end();
          return;
        }
        primary200Hits++;
        res.setHeader('etag', '"p1"');
        res.end(payload);
        return;
      }
      if (req.url === '/oversized-header') {
        res.writeHead(200, { 'content-length': '999999' });
        res.end('tiny');
        return;
      }
      res.setHeader('etag', `"${req.url}"`);
      res.end(payload);
    });
    await new Promise<void>((r) => srv.listen(0, r));
    const base = `http://localhost:${(srv.address() as any).port}`;

    try {
      // Max 8 entries and 40 KB byte budget
      const ac = new AbortController();
      const h = new Http(ac.signal, 8, 40_000);
      expect((await h.json<{ items: unknown[] }>(base + '/primary')).items.length).toBe(80);
      expect(primary200Hits).toBe(1);

      // Churn through 20 ephemeral URLs while revalidating /primary periodically: true LRU keeps /primary alive!
      for (let i = 0; i < 20; i++) {
        await h.text(`${base}/item/${i}`);
        if (i % 4 === 0) await h.json(`${base}/primary`);
        expect(h.cacheSize).toBeLessThanOrEqual(8);
        expect(h.cacheBytes).toBeLessThanOrEqual(40_000);
      }
      await h.json(`${base}/primary`);
      expect(primary200Hits).toBe(1); // Never evicted -> always sent If-None-Match: "p1" -> 304!

      await expect(h.buffer(`${base}/oversized-header`, { maxBytes: 1024 })).rejects.toThrow(/over 1024 bytes/);
    } finally {
      srv.close();
    }
  });

  it('benchmarks memoized UTF-8 text() on fresh max-age cache hits vs repeated Buffer.toString("utf8") + FIFO', async () => {
    const bigJson = JSON.stringify({ vehicles: Array.from({ length: 600 }, (_, i) => ({ id: `v:${i}`, lat: 48.1486, lon: 17.1077, route: '93' })) });
    const rawBuf = Buffer.from(bigJson, 'utf8');
    const srv = createServer((_req, res) => {
      res.setHeader('cache-control', 'public, max-age=120');
      res.end(rawBuf);
    });
    await new Promise<void>((r) => srv.listen(0, r));
    const url = `http://localhost:${(srv.address() as any).port}/feed`;

    try {
      const h = new Http(new AbortController().signal);
      const first = await h.text(url);
      expect(first.length).toBe(bigJson.length);

      const READS = 2500;
      const beforeMs = benchMs(() => {
        for (let i = 0; i < READS; i++) {
          const s = rawBuf.toString('utf8');
          if (s.length === 0) throw new Error('empty');
        }
      });

      const t0 = performance.now();
      for (let i = 0; i < READS; i++) {
        const s = await h.text(url);
        if (s.length === 0) throw new Error('empty');
      }
      const afterMs = performance.now() - t0;

      logBench('L37', 'Http fresh cached 45KB UTF-8 text() hit', beforeMs, afterMs, READS, 'memoized immutable string + bounded LRU');
      expect(afterMs).toBeLessThan(beforeMs);
    } finally {
      srv.close();
    }
  });
});

describe('L38: guard.ts — O(1) monotonic-LRU RateLimiter, allocation-free IPv6 /64 clientKey & O(1) Gate', () => {
  function baselineClientKey(req: IncomingMessage, trust: string): string {
    let ip = '';
    if (trust === 'cloudflare') ip = String(req.headers['cf-connecting-ip'] ?? '');
    else if (trust === 'proxy') ip = String(req.headers['x-forwarded-for'] ?? '').split(',').pop()!.trim();
    if (!ip || ip.length > 45) ip = req.socket?.remoteAddress ?? '?';
    if (ip.startsWith('::ffff:')) ip = ip.slice(7);
    if (ip.includes(':')) {
      const [a, b = ''] = ip.split('::'), h = a ? a.split(':') : [], t = b ? b.split(':') : [];
      const full = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
      ip = full.slice(0, 4).join(':');
    }
    return ip;
  }

  it('retains active visitors under flood eviction (true LRU), matches baseline clientKey on all IPv4/IPv6 shapes, and enforces Gate/BodyCache limits', async () => {
    // Retain active viewer under flood: advance >=1s so amortized 1s LRU promotion refreshes Map order
    const rl = new RateLimiter(100);
    expect(rl.take('active-viewer', 0, 5, 1000, 3)).toBe(true); // 2 tokens remaining
    for (let i = 0; i < 150; i++) {
      rl.take(`bot:${i}`, 1, 10, 1000 + i * 25);
      if (i % 40 === 39) expect(rl.take('active-viewer', 0, 5, 1000 + i * 25 + 1000, 0)).toBe(true);
    }
    expect(rl.size).toBe(100);
    // Active viewer's depleted bucket (2 tokens left, not reset to burst=5!) survived the 150-bot flood
    expect(rl.take('active-viewer', 0, 5, 6000, 3)).toBe(false);
    expect(rl.take('active-viewer', 0, 5, 6000, 2)).toBe(true);

    // Monotonic early-exit prune removes entries older than 120s while preserving newer ones
    rl.prune(123_500);
    expect(rl.size).toBeLessThan(100);
    expect(rl.size).toBeGreaterThan(0);

    // 2. Exact parity across IPv4, IPv4-mapped IPv6, compressed & full IPv6, Cloudflare, and X-Forwarded-For chains
    const cases: [Record<string, string>, string, string][] = [
      [{}, '127.0.0.1', ''],
      [{}, '::ffff:10.0.0.42', ''],
      [{}, '::1', ''],
      [{}, 'fe80::', ''],
      [{}, '2001:db8:85a3::8a2e:370:7334', ''],
      [{}, '2001:db8:1:2:3:4:5:6', ''],
      [{}, '2001::1:2:3:4:5', ''],
      [{ 'cf-connecting-ip': '2a02:26f0:9100:12ab:cd01:2345:6789:abcd' }, '10.0.0.1', 'cloudflare'],
      [{ 'x-forwarded-for': '198.51.100.1, 2001:4860:4860::8888' }, '10.0.0.1', 'proxy'],
    ];
    for (const [headers, remoteAddress, trust] of cases) {
      const req = { headers, socket: { remoteAddress } } as unknown as IncomingMessage;
      expect(clientKey(req, trust)).toBe(baselineClientKey(req, trust));
    }

    // 3. Gate concurrency + Busy rejection + BodyCache byte cap
    const gate = new Gate(2, 2);
    const releases: (() => void)[] = [];
    const hold = () => new Promise<string>((r) => { releases.push(() => r('ok')); });
    const p1 = gate.run(hold), p2 = gate.run(hold), p3 = gate.run(async () => 'q1'), p4 = gate.run(async () => 'q2');
    await expect(gate.run(async () => 'overflow')).rejects.toBeInstanceOf(Busy);
    for (const fn of releases) fn();
    expect(await Promise.all([p1, p2, p3, p4])).toEqual(['ok', 'ok', 'q1', 'q2']);

    const bc = new BodyCache(100);
    bc.set('a', Buffer.alloc(40));
    bc.set('b', Buffer.alloc(40));
    bc.get('a'); // promote 'a'
    bc.set('c', Buffer.alloc(40)); // evicts 'b'
    expect(bc.get('a')).toBeDefined();
    expect(bc.get('b')).toBeUndefined();
    expect(bc.bytes).toBe(80);
  });

  it('benchmarks O(1) RateLimiter flood eviction + clientKey IPv6 /64 extraction vs O(N) scan + array-split baseline', () => {
    class BaselineRateLimiter {
      private m = new Map<string, { n: number; t: number }>();
      constructor(private max = 4000) {}
      take(key: string, rate: number, burst: number, now: number, cost = 1): boolean {
        let b = this.m.get(key);
        if (!b) {
          if (this.m.size >= this.max) this.prune(now);
          b = { n: burst, t: now };
          this.m.set(key, b);
        }
        b.n = Math.min(burst, b.n + ((now - b.t) / 1000) * rate);
        b.t = now;
        if (b.n < cost) return false;
        b.n -= cost;
        return true;
      }
      prune(now: number) {
        for (const [k, b] of this.m) if (now - b.t > 120e3) this.m.delete(k);
        if (this.m.size >= this.max) {
          let i = this.max >> 2;
          for (const k of this.m.keys()) { if (!i--) break; this.m.delete(k); }
        }
      }
    }

    const CAP = 20_000, REQS = 20_000;
    const baseRl = new BaselineRateLimiter(CAP);
    const optRl = new RateLimiter(CAP);
    // Pre-warm both limiters to capacity (20,000 active buckets)
    for (let i = 0; i < CAP; i++) {
      baseRl.take(`warm:${i}`, 60, 2500, 1_000_000);
      optRl.take(`warm:${i}`, 60, 2500, 1_000_000);
    }
    const reqs = Array.from({ length: 32 }, (_, i) => ({
      headers: { 'x-forwarded-for': `10.0.0.1, 2a02:26f0:${100 + i}:${200 + i}::${i + 1}` },
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as IncomingMessage));
    const floodKeys = Array.from({ length: 2500 }, (_, i) => `flood:${i}`);

    let floodCursorA = 0;
    const beforeMs = benchMs(() => {
      for (let i = 0; i < REQS; i++) {
        const ip = baselineClientKey(reqs[i & 31], 'proxy');
        const k = (i & 15) === 0 ? floodKeys[floodCursorA++ % floodKeys.length] : ip;
        baseRl.take(k, 60, 2500, 1_005_000 + (i >> 3));
      }
      for (let p = 0; p < 10; p++) baseRl.prune(1_010_000 + p * 100);
    });

    let floodCursorB = 0;
    const afterMs = benchMs(() => {
      for (let i = 0; i < REQS; i++) {
        const ip = clientKey(reqs[i & 31], 'proxy');
        const k = (i & 15) === 0 ? floodKeys[floodCursorB++ % floodKeys.length] : ip;
        optRl.take(k, 60, 2500, 1_005_000 + (i >> 3));
      }
      for (let p = 0; p < 10; p++) optRl.prune(1_010_000 + p * 100);
    });

    logBench('L38', 'Guard 20k-bucket RateLimiter + IPv6 clientKey + prune', beforeMs, afterMs, REQS);
    expect(afterMs).toBeLessThan(beforeMs);
  });
});

describe('L39: adapter.ts & runtime.ts — DST-exact timezone cache, slice CSV & compiled XML helpers, and Runner KV cache', () => {
  const rawFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: CITY.tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  function baselineLocalOffsetMs(t: number): number {
    const p: Record<string, string> = {};
    for (const { type, value } of rawFmt.formatToParts(new Date(t))) p[type] = value;
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(t / 1000) * 1000;
  }
  function baselineCsv(text: string): Record<string, string>[] {
    const rows: string[][] = []; let row: string[] = [], f = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
      else if (c === '"') q = true;
      else if (c === ',') { row.push(f); f = ''; }
      else if (c === '\n') { row.push(f.endsWith('\r') ? f.slice(0, -1) : f); rows.push(row); row = []; f = ''; }
      else f += c;
    }
    if (f || row.length) { row.push(f); rows.push(row); }
    const head = rows.shift()?.map((h) => h.trim().replace(/^\ufeff/, '')) ?? [];
    return rows.filter((r) => r.length > 1 || r[0]).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
  }

  it('matches exact DST transition-minute offsets, RFC-4180 CSV edge cases, XML CDATA, and Runner read-through KV isolation', async () => {
    // 1. EU & US spring-forward and fall-back DST transition minute-by-minute check across active CITY.tz
    for (const baseUtc of [
      Date.UTC(2026, 2, 8, 6, 30),
      Date.UTC(2026, 2, 29, 0, 30),
      Date.UTC(2026, 9, 25, 0, 30),
      Date.UTC(2026, 10, 1, 5, 30),
      Date.UTC(2026, 6, 15, 12, 0),
    ]) {
      for (let m = 0; m < 90; m += 5) {
        const t = baseUtc + m * 60_000 + 17_000;
        expect(localOffsetMs(t)).toBe(baselineLocalOffsetMs(t));
      }
    }
    const sampleUtc = Date.UTC(2026, 6, 15, 23, 30);
    const expectedDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: CITY.tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(sampleUtc));
    expect(localDate(sampleUtc)).toBe(expectedDate);

    // 2. CSV parity with BOM, quotes, escaped quotes, embedded newlines, and short trailing rows
    const trickyCsv = '\ufeffstop_id,stop_name,desc\r\n1,"Hlavná stanica, ""A""","Line 1\nLine 2"\r\n\r\n2,Most SNP\n';
    expect(csv(trickyCsv)).toEqual(baselineCsv(trickyCsv));

    // 3. XML CDATA + attributes parity
    const xml = '<rss><item id="1"><title><![CDATA[ Dunaj & Most ]]></title><link href="x"/></item></rss>';
    expect(xmlText(xml, 'title')).toBe('Dunaj & Most');
    expect(xmlAll(xml, 'link')[0].attrs.href).toBe('x');

    // 4. Runner read-through/write-through KV cache eliminates repeated db.kvGetEntry calls and isolates caller mutations
    const store = new Store();
    const db = new Db(':memory:');
    const kvGetSpy = vi.spyOn(db, 'kvGetEntry');
    let polls = 0;
    const runner = new Runner(
      defineAdapter({
        id: 'gtfs-test',
        intervalMs: 15000,
        async poll(ctx) {
          if (polls++ === 0) ctx.cacheSet('stops', { s1: 'Račianske mýto' }, 60_000);
          const cached = ctx.cacheGet<Record<string, string>>('stops')!;
          expect(cached.s1).toBe('Račianske mýto');
          cached.s1 = 'MUTATED_BY_CALLER'; // must not corrupt cached state!
          expect(ctx.cacheGet('missing-key')).toBeUndefined();
        },
      }),
      store,
      db,
      {} as NodeJS.ProcessEnv,
    );

    await runner.tick();
    await runner.tick();
    await runner.tick();
    runner.stop();
    // 'stops' was populated via write-through (0 db.kvGetEntry calls!) and 'missing-key' was negative-cached after 1 miss
    expect(kvGetSpy).toHaveBeenCalledTimes(1);

    // 5. Persisted KV TTL carries across restart into a fresh Runner's in-memory cache
    vi.useFakeTimers();
    try {
      const t0 = 1_796_000_000_000;
      vi.setSystemTime(t0);
      const runnerA = new Runner(defineAdapter({ id: 'sky', intervalMs: 60_000, async poll() {} }), store, db, {} as NodeJS.ProcessEnv);
      runnerA.ctx.cacheSet('gp', { norad: 25544 }, 10_000);
      runnerA.stop();

      // Fresh Runner B (simulating server restart) reads 'gp' from Db into its memory cache, then expires after TTL
      const runnerB = new Runner(defineAdapter({ id: 'sky', intervalMs: 60_000, async poll() {} }), store, db, {} as NodeJS.ProcessEnv);
      expect(runnerB.ctx.cacheGet('gp')).toEqual({ norad: 25544 });
      vi.setSystemTime(t0 + 5_000);
      expect(runnerB.ctx.cacheGet('gp')).toEqual({ norad: 25544 });
      vi.setSystemTime(t0 + 10_001);
      expect(runnerB.ctx.cacheGet('gp')).toBeUndefined();
      runnerB.stop();

      // 6. Slow adapter no-setter polls skip back-to-back state writes but refresh persisted `at` & row TTL past threshold
      let slowCall = 0;
      const slowAdapter = defineAdapter({
        id: 'slow-wx',
        intervalMs: 10 * 60e3, // staleAfter = 40m -> refresh threshold = min(20m, 8h) = 20m
        async poll(ctx) {
          if (slowCall++ === 0) ctx.env('weather', { tempC: 12 });
          // Subsequent polls intentionally call no setter (unchanged upstream observation)
        },
      });
      vi.setSystemTime(t0);
      const slowRunner = new Runner(slowAdapter, store, db, {} as NodeJS.ProcessEnv);
      await slowRunner.tick();
      expect(db.kvGet('state:slow-wx').at).toBe(t0);

      // Poll 2 (+10m, below 20m threshold): skips heavy write; persisted `at` stays `t0`
      vi.setSystemTime(t0 + 10 * 60e3);
      await slowRunner.tick();
      expect(db.kvGet('state:slow-wx').at).toBe(t0);

      // Poll 3 (+25m, past 20m threshold): advances persisted `at` and refreshes TTL even with no setter called
      vi.setSystemTime(t0 + 25 * 60e3);
      await slowRunner.tick();
      expect(db.kvGet('state:slow-wx').at).toBe(t0 + 25 * 60e3);
      slowRunner.stop();

      // Restarting at +45m restores as 'ok' (since 45m - 25m = 20m < 40m staleAfter), not 'stale'!
      vi.setSystemTime(t0 + 45 * 60e3);
      const restartedSlow = new Runner(slowAdapter, new Store(), db, {} as NodeJS.ProcessEnv);
      restartedSlow.start();
      expect(restartedSlow.health.state).toBe('ok');
      restartedSlow.stop();
    } finally {
      vi.useRealTimers();
    }
    db.close();
  });

  it('benchmarks DST-cached iCal/localTime + slice CSV + Runner KV cache vs baseline implementations', () => {
    const icalFeed = [
      'BEGIN:VCALENDAR',
      ...Array.from({ length: 120 }, (_, i) =>
        `BEGIN:VEVENT\r\nUID:ev-${i}\r\nSUMMARY:Concert ${i}\r\nDTSTART:20260715T193000\r\nDTEND:20260715T220000\r\nEND:VEVENT`,
      ),
      'END:VCALENDAR',
    ].join('\r\n');

    const gtfsCsv = [
      'trip_id,route_id,service_id,trip_headsign,direction_id,shape_id',
      ...Array.from({ length: 2000 }, (_, i) => `T${i},R${i % 40},WKD,"Petržalka - ŽST (${i})",${i & 1},SHP_${i % 40}`),
    ].join('\r\n');

    const db = new Db(':memory:');
    const store = new Store();
    const runner = new Runner(defineAdapter({ id: 'kv-bench', intervalMs: 15000, async poll() {} }), store, db, {} as NodeJS.ProcessEnv);
    runner.ctx.cacheSet('routes', { r1: '1', r4: '4', r61: '61', r93: '93' }, 300_000);

    const ops = 240 + 2000 + 500;
    const beforeMs = benchMs(() => {
      for (let i = 0; i < 240; i++) baselineLocalOffsetMs(1_796_000_000_000 + i * 60_000);
      baselineCsv(gtfsCsv);
      for (let i = 0; i < 500; i++) db.kvGet('kv-bench:routes');
    }, 3);

    const afterMs = benchMs(() => {
      ical(icalFeed); // 120 events * 2 timestamps * 2 offset checks = 480 localOffsetMs lookups + regex parse
      csv(gtfsCsv);
      for (let i = 0; i < 500; i++) runner.ctx.cacheGet('routes');
    }, 3);

    runner.stop();
    db.close();
    logBench('L39', 'Adapter localOffsetMs/ical + GTFS csv + Runner KV cache', beforeMs, afterMs, ops);
    expect(afterMs).toBeLessThan(beforeMs);
  });
});

describe('L40: intel/engine.ts — Lazy per-tick kind indexing, dirty-tracked SQLite baseline cache & bounded LRU diffing', () => {
  it('indexes entities/events by kind with mutation safety and skips SQLite kvSet when stats/memory are clean', () => {
    const store = new Store();
    const db = new Db(':memory:');
    const kvSetSpy = vi.spyOn(db, 'kvSet');
    const now = 1_796_000_000_000;

    store.setEntities('dpb', '', [
      ent('b1', { kind: 'bus' }),
      ent('b2', { kind: 'bus' }),
      ent('t1', { kind: 'lightrail' }),
      ent('a1', { kind: 'aircraft' }),
    ]);
    store.setEvents('alerts', '', [evt('e1', { kind: 'transit-alert' }), evt('e2', { kind: 'weather-alert' })]);

    const rules: Rule[] = [
      {
        id: 'transit-check',
        run(c) {
          const buses = c.entities('bus');
          expect(buses.length).toBe(2);
          buses.pop(); // Mutating returned array must NOT corrupt index for subsequent rules!
          expect(c.entities('bus').length).toBe(2);
          expect(c.entities('bus', 'lightrail').length).toBe(3);
          expect(c.events('transit-alert').length).toBe(1);
          const b = c.baseline('busCount', 2);
          c.emit({ id: 'obs:buses', kind: 'transit', text: `Buses=${b.mean.toFixed(1)}`, certainty: 'observed', weight: 0.4, evidence: c.entities('bus') });
        },
      },
    ];

    const intel = new Intelligence(store, db, rules);
    // Tick 1 at `now`: baseline updates (>55s since 0), writes intel:stats once, intel:seen 0 times
    intel.tick(now);
    expect(kvSetSpy).toHaveBeenCalledTimes(1);
    expect(store.observations.get('obs:buses')?.evidence).toEqual(['b1', 'b2']);

    // Tick 2 at `now + 20s` and Tick 3 at `now + 40s`: within 55s baseline window -> 0 SQLite kvSet writes!
    kvSetSpy.mockClear();
    intel.tick(now + 20_000);
    intel.tick(now + 40_000);
    expect(kvSetSpy).toHaveBeenCalledTimes(0);

    // Tick 4 at `now + 60s`: >55s elapsed -> baseline updates and writes intel:stats once
    intel.tick(now + 60_000);
    expect(kvSetSpy).toHaveBeenCalledTimes(1);

    // Hydrating a new Intelligence instance from Db restores exact baseline stats
    const restored = new Intelligence(store, db, [
      {
        id: 'verify-restore',
        run(c) {
          expect(c.baseline('busCount', 2).n).toBe(2);
        },
      },
    ]);
    restored.tick(now + 65_000);
    db.close();
  });

  it('benchmarks Intelligence.tick() across 3,000 entities, 800 events & 24 kind queries vs linear-filter + unconditional SQLite kvSet baseline', () => {
    const store = new Store();
    const kinds: Entity['kind'][] = ['bus', 'lightrail', 'bikeshare', 'station', 'sensor', 'aircraft', 'camera', 'venue'];
    const ents: Entity[] = [];
    for (let i = 0; i < 3000; i++) ents.push(ent(`e:${i}`, { kind: kinds[i % kinds.length] }));
    store.setEntities('city', '', ents);

    const evKinds: CityEvent['kind'][] = ['transit-alert', '311', 'traffic', 'weather-alert', 'concert', 'construction'];
    const evs: CityEvent[] = [];
    for (let i = 0; i < 800; i++) evs.push(evt(`ev:${i}`, { kind: evKinds[i % evKinds.length] }));
    store.setEvents('city', '', evs);

    const rules: Rule[] = Array.from({ length: 12 }, (_, r) => ({
      id: `rule-${r}`,
      run(c) {
        const a = c.entities(kinds[r % kinds.length]);
        const b = c.entities('bus', 'lightrail');
        const e = c.events(evKinds[r % evKinds.length]);
        const stat = c.baseline(`k:${r}`, a.length + e.length);
        if (b.length > 0 && stat.n >= 0) {
          c.emit({ id: `o:${r}`, kind: 'transit', text: `Rule ${r} active (${a.length})`, certainty: 'observed', weight: 0.5, evidence: a.slice(0, 3) });
        }
      },
    }));

    const baseDb = new Db(':memory:');
    const optDb = new Db(':memory:');
    const intel = new Intelligence(store, optDb, rules);
    const baseStats = new Map<string, { mean: number; v: number; n: number; at: number }>();
    const baseMem = new Map<string, number>();
    const baseWritten = new Map<string, string>();

    const TICKS = 45; // 45 ticks * 20s = 15 minutes simulated
    const baseT = 1_796_000_000_000;

    const beforeMs = benchMs(() => {
      for (let i = 0; i < TICKS; i++) {
        const now = baseT + i * 20_000;
        const evArr = [...store.events.values()];
        const enArr = [...store.entities.values()];
        const mine = new Map<string, any>();
        const c: Ctx = {
          now,
          store,
          env: <T = any>(k: string) => store.envs.get(k)?.value as T | undefined,
          events: (...k: CityEvent['kind'][]) => evArr.filter((x) => k.includes(x.kind)),
          entities: (...k: Entity['kind'][]) => enArr.filter((x) => k.includes(x.kind)),
          baseline: (key: string, v: number) => {
            const s = baseStats.get(key) ?? { mean: v, v: 0, n: 0, at: 0 };
            const out = { mean: s.mean, sd: Math.sqrt(s.v), n: s.n };
            if (now - s.at > 55e3) {
              const a = Math.max(0.02, 1 / (s.n + 1)), d = v - s.mean;
              s.mean += a * d; s.v = (1 - a) * (s.v + a * d * d); s.n++; s.at = now; baseStats.set(key, s);
            }
            return out;
          },
          seenBefore: (key: string, ttl: number) => {
            const t = baseMem.get(key); baseMem.set(key, now); return t !== undefined && now - t < ttl;
          },
          emit: (o: any) => {
            const ev = o.evidence ?? [];
            mine.set(o.id, { ...o, t: o.t ?? now, evidence: ev.map((x: any) => x.id).slice(0, 12), sources: [...new Set([...(o.sources ?? []), ...ev.map((x: any) => x.source)])], expires: o.expires ?? now + 90e3 });
          },
        };
        for (const r of rules) r.run(c);
        for (const o of mine.values()) {
          store.putObservation(o);
          if (baseWritten.get(o.id) !== o.text) { baseWritten.set(o.id, o.text); baseDb.writeObs(store.observations.get(o.id)!); }
        }
        baseDb.kvSet('intel:stats', [...baseStats]);
        baseDb.kvSet('intel:seen', [...baseMem]);
      }
    }, 3);

    let tickCounter = TICKS;
    const afterMs = benchMs(() => {
      for (let i = 0; i < TICKS; i++) {
        intel.tick(baseT + tickCounter++ * 20_000);
      }
    }, 3);

    baseDb.close();
    optDb.close();
    logBench('L40', 'Intelligence.tick (3k entities, 800 events, 12 rules)', beforeMs, afterMs, TICKS);
    expect(afterMs).toBeLessThan(beforeMs);
  });
});
