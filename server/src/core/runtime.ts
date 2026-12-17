import type { SourceHealth } from '../../../shared/model.ts';
import { HttpError, type Adapter, type AdapterContext } from './adapter.ts';
import type { Db } from './db.ts';
import { Http } from './http.ts';
import type { Store } from './store.ts';

/**
 * A copy that owns its strings. A title cut out of a downloaded feed can share the whole download's memory, so what a
 * slow source hands over (and what is kept of it for the next start) would hold every byte of its last answer: 11 MB
 * for one library calendar. The copy goes through JSON, the form these values are stored and sent in anyway.
 */
const own = <T>(v: T): T => JSON.parse(JSON.stringify(v));

const MAX_RUNNER_KV_ENTRIES = 64;
const MAX_RUNNER_KV_BYTES = 1_000_000;
const MAX_SINGLE_KV_BYTES = 256_000;

interface KvMemEntry {
  miss: boolean;
  primitive: boolean;
  val: unknown;
  raw: string;
  bytes: number;
  exp: number | null;
}

/**
 * First-poll delays for a cold start, one per adapter in `list` order. Every adapter fetches the moment the server boots, and on
 * one shared vCPU that burst aborts outbound requests. Streams connect within 4 s (each is one long request), polling adapters
 * take even slots across `spreadMs`, and heavy ones wait for the back 40% of the window so the light feeds fill the map first.
 * With spreadMs 0 everything starts at once.
 */
export function startupSchedule(list: Pick<Adapter, 'stream' | 'heavy'>[], spreadMs: number): number[] {
  const len = list.length;
  const out = new Array<number>(len).fill(0);
  if (spreadMs <= 0) return out;
  const polls: number[] = [];
  let k = 0;
  for (let i = 0; i < len; i++) {
    if (list[i].stream) out[i] = Math.min(k++ * 250, 4000);
    else polls.push(i);
  }
  const last = Math.max(1, polls.length - 1);
  const heavyFloor = spreadMs * 0.6;
  for (let n = 0; n < polls.length; n++) {
    const idx = polls[n];
    const slot = (n / last) * spreadMs;
    out[idx] = Math.round(list[idx].heavy ? Math.max(slot, heavyFloor) : slot);
  }
  return out;
}

/** Owns the life of one adapter: schedule, backoff, health. Nothing here may throw outward. */
export class Runner {
  private abort = new AbortController();
  private timer?: NodeJS.Timeout;
  private http: Http;
  private kvMem = new Map<string, KvMemEntry>();
  private kvBytes = 0;
  health: SourceHealth;
  ctx: AdapterContext;
  /** last good output of slow sources, so a restart neither blanks the city nor re-polls everyone */
  private keep: { at: number; newest?: number; ent: Record<string, any[]>; ev: Record<string, any[]>; env: Record<string, any> } = { at: 0, ent: {}, ev: {}, env: {} };
  private keepDirty = false;
  private lastKeepPersistAt = 0;
  private get slow() { return !!this.adapter.poll && this.adapter.intervalMs >= 5 * 60e3; }

  private putKvMem(key: string, entry: KvMemEntry) {
    const prev = this.kvMem.get(key);
    if (prev) {
      this.kvBytes -= prev.bytes;
      this.kvMem.delete(key);
    }
    if (entry.bytes > MAX_SINGLE_KV_BYTES) return;
    this.kvMem.set(key, entry);
    this.kvBytes += entry.bytes;
    while (this.kvMem.size > MAX_RUNNER_KV_ENTRIES || this.kvBytes > MAX_RUNNER_KV_BYTES) {
      const oldest = this.kvMem.keys().next().value;
      if (oldest === undefined) break;
      this.kvBytes -= this.kvMem.get(oldest)!.bytes;
      this.kvMem.delete(oldest);
    }
  }

  private readKvCached(prefixKey: string, shortKey: string): any {
    if (!this.db) return undefined;
    const hit = this.kvMem.get(shortKey);
    if (hit !== undefined) {
      if (hit.exp !== null && hit.exp < Date.now()) {
        this.kvBytes -= hit.bytes;
        this.kvMem.delete(shortKey);
      } else {
        if (this.kvMem.size > 1) {
          this.kvMem.delete(shortKey);
          this.kvMem.set(shortKey, hit);
        }
        if (hit.miss) return undefined;
        return hit.primitive ? hit.val : JSON.parse(hit.raw);
      }
    }
    const entry = this.db.kvGetEntry(prefixKey);
    if (entry === undefined) {
      this.putKvMem(shortKey, { miss: true, primitive: true, val: undefined, raw: '', bytes: shortKey.length + 16, exp: null });
      return undefined;
    }
    const { v: val, exp } = entry;
    const primitive = val === null || (typeof val !== 'object' && typeof val !== 'function');
    const raw = primitive ? '' : JSON.stringify(val);
    const bytes = shortKey.length + (primitive ? 32 : raw.length);
    this.putKvMem(shortKey, { miss: false, primitive, val: primitive ? val : null, raw, bytes, exp });
    return val;
  }

  private writeKvCached(prefixKey: string, shortKey: string, v: unknown, ttl?: number) {
    if (!this.db) return;
    this.db.kvSet(prefixKey, v, ttl);
    const norm = v ?? null;
    const primitive = norm === null || (typeof norm !== 'object' && typeof norm !== 'function');
    const raw = primitive ? '' : JSON.stringify(norm);
    const bytes = shortKey.length + (primitive ? 32 : raw.length);
    const exp = ttl ? Date.now() + ttl : null;
    this.putKvMem(shortKey, { miss: false, primitive, val: primitive ? norm : null, raw, bytes, exp });
  }

  constructor(public adapter: Adapter, private store: Store, private db: Db | null, private env = process.env) {
    const a = adapter, id = a.id;
    this.http = new Http(this.abort.signal);
    this.health = { id, state: 'starting', failures: 0, entities: 0, events: 0, intervalMs: a.intervalMs };
    const allowed = new Set([...(a.requires ?? []), ...(a.optional ?? [])]);
    const noteBatch = (list: { t?: number }[]) => {
      const cap = Date.now() + 60e3;
      let newest = this.health.newestObservation ?? 0;
      for (let i = 0; i < list.length; i++) {
        const t = list[i].t;
        if (t && t <= cap && t > newest) newest = t;
      }
      if (newest > (this.health.newestObservation ?? 0)) this.health.newestObservation = newest;
    };
    const noteOne = (t?: number) => {
      if (t && t <= Date.now() + 60e3 && t > (this.health.newestObservation ?? 0)) this.health.newestObservation = t;
    };
    this.ctx = {
      json: (u, o) => this.http.json(u, o), text: (u, o) => this.http.text(u, o), buffer: (u, o) => this.http.buffer(u, o),
      setEntities: (l, s = '') => {
        noteBatch(l);
        if (this.slow) { this.keep.ent[s] = l = own(l); this.keepDirty = true; }
        store.setEntities(id, s, l);
      },
      upsertEntities: (l) => {
        noteBatch(l);
        for (let i = 0; i < l.length; i++) store.putEntity(l[i]);
      },
      setEvents: (l, s = '') => {
        noteBatch(l);
        if (this.slow) { this.keep.ev[s] = l = own(l); this.keepDirty = true; }
        store.setEvents(id, s, l);
      },
      upsertEvents: (l) => {
        noteBatch(l);
        for (let i = 0; i < l.length; i++) store.putEvent(l[i]);
      },
      env: (key, value, t = Date.now(), basis = 'observed') => {
        noteOne(t);
        let r = { key, value, t, source: id, basis };
        if (this.slow) { this.keep.env[key] = r = own(r); this.keepDirty = true; }
        store.setEnv(r);
      },
      getEnv: (k) => store.envs.get(k),
      cacheGet: (k) => this.readKvCached(id + ':' + k, k),
      cacheSet: (k, v, ttl) => this.writeKvCached(id + ':' + k, k, v, ttl),
      secret: (n) => (allowed.has(n) ? env[n] || undefined : undefined),
      alive: () => this.ok(),
      log: (m) => console.log(`[${id}] ${m}`),
      signal: this.abort.signal,
    };
  }

  start(delay = 0) {
    const missing = (this.adapter.requires ?? []).filter((k) => !this.env[k]);
    if (missing.length) { Object.assign(this.health, { state: 'dormant', missing }); this.store.setHealth({ ...this.health }); return; }
    const wait = this.restore(); this.store.setHealth({ ...this.health });
    this.timer = setTimeout(() => this.tick(), Math.max(delay, wait));
  }
  /** Reload the last good result; returns how long until this source is due again. */
  private restore(): number {
    if (!this.slow || !this.db) return 0;
    try {
      const k = this.db.kvGet('state:' + this.adapter.id); if (!k?.at) return 0; const now = Date.now(), live = (x: any) => !x.expires || x.expires > now; this.keep = k; this.lastKeepPersistAt = k.at;
      for (const [s, l] of Object.entries<any[]>(k.ent)) this.store.setEntities(this.adapter.id, s, l.filter(live)); for (const [s, l] of Object.entries<any[]>(k.ev)) this.store.setEvents(this.adapter.id, s, l.filter(live)); for (const r of Object.values<any>(k.env)) this.store.setEnv(r);
      Object.assign(this.health, this.store.countBy(this.adapter.id), { lastSuccess: k.at, newestObservation: k.newest, state: now - k.at < this.staleAfter ? 'ok' : 'stale' }); return Math.max(0, k.at + this.adapter.intervalMs - now);
    } catch { return 0; }
  }
  stop() { clearTimeout(this.timer); this.abort.abort(); }

  private ok() {
    const h = this.health; h.lastSuccess = Date.now(); h.failures = 0; h.state = 'ok'; delete h.error;
  }
  async tick() {
    const a = this.adapter, h = this.health;
    if (this.abort.signal.aborted) return;
    h.lastAttempt = Date.now();
    let wait = a.intervalMs * (0.95 + Math.random() * 0.1), good = true;
    try {
      if (a.poll) await a.poll(this.ctx); else if (a.stream) { await a.stream(this.ctx); wait = 1000; }
      this.ok();
      if (this.slow) {
        const now = Date.now();
        const ttl = Math.max(3 * a.intervalMs, 864e5);
        // Skip heavy JSON write on no-op polls, but refresh persisted `at` & row TTL before half of `staleAfter` or `ttl / 3`.
        const refreshEvery = Math.min(this.staleAfter * 0.5, ttl / 3);
        const dueHeartbeat = this.keep.at > 0 && now - this.lastKeepPersistAt >= refreshEvery;
        this.keep.at = now;
        this.keep.newest = h.newestObservation;
        if (this.keepDirty || dueHeartbeat) {
          this.keepDirty = false;
          this.lastKeepPersistAt = now;
          try { this.db?.kvSet('state:' + a.id, this.keep, ttl); } catch { /* optional */ }
        }
      }
    } catch (e: any) {
      good = false; h.failures++;
      h.error = String(e?.message ?? e).slice(0, 220);
      h.state = h.lastSuccess && Date.now() - h.lastSuccess < this.staleAfter ? 'stale' : 'error';
      // start from at most a minute so a slow daily source recovers from a blip long before tomorrow
      const base = Math.min(Math.min(Math.max(a.intervalMs, 5000), 60e3) * 2 ** Math.min(h.failures, 8), Math.max(Math.min(a.intervalMs, 3 * 3600e3), 15 * 60e3));
      wait = Math.max(base * (0.8 + Math.random() * 0.4), e instanceof HttpError ? (e.retryAfterMs ?? 0) : 0);
      if (!this.abort.signal.aborted && (h.failures & (h.failures - 1)) === 0) console.warn(`[${a.id}] ${h.error} (failure ${h.failures}, retry in ${Math.round(wait / 1000)}s)`);
    }
    h.latencyMs = Math.round(this.http.lastLatency) || undefined;
    Object.assign(h, this.store.countBy(a.id));
    this.store.setHealth({ ...h });
    try { this.db?.writeHealth(h, good); } catch { /* history is optional */ }
    if (!this.abort.signal.aborted) this.timer = setTimeout(() => this.tick(), wait);
  }
  get staleAfter() { return this.adapter.staleAfterMs ?? this.adapter.intervalMs * 4; }
  /** Called periodically: a source that silently stopped succeeding must not look healthy. */
  checkStale(now = Date.now()) {
    const h = this.health;
    if (h.state === 'ok' && h.lastSuccess && now - h.lastSuccess > this.staleAfter) { h.state = 'stale'; this.store.setHealth({ ...h }); }
  }
}
