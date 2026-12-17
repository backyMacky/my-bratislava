import type { CityEvent, Entity, Observation } from '../../../shared/model.ts';
import type { Db } from '../core/db.ts';
import type { Store } from '../core/store.ts';

export interface Ctx {
  now: number; store: Store;
  env<T = any>(key: string): T | undefined;
  events(...kinds: CityEvent['kind'][]): CityEvent[];
  entities(...kinds: Entity['kind'][]): Entity[];
  /** remembered numbers, for "unusual compared with the last hours" */
  baseline(key: string, value: number): { mean: number; sd: number; n: number };
  seenBefore(key: string, ttlMs: number): boolean;
  emit(o: Omit<Observation, 't' | 'sources' | 'evidence'> & { t?: number; evidence?: (CityEvent | Entity)[]; sources?: string[] }): void;
}
export interface Rule { id: string; run(c: Ctx): void }

interface StatRecord {
  mean: number;
  v: number;
  sd: number;
  n: number;
  at: number;
}

const MAX_STATS = 1024;
const MAX_MEMORY = 4096;
const MAX_WRITTEN = 2048;
const MEMORY_TTL_MS = 3 * 86400e3;
const MEMORY_PRUNE_INTERVAL_MS = 60e3;

/** Cross-source pattern matching. Each tick recomputes the current set; stale observations fall away. */
export class Intelligence {
  private stats = new Map<string, StatRecord>();
  private memory = new Map<string, number>();
  private written = new Map<string, string>();
  private lastPrune = -Infinity;

  constructor(private store: Store, private db: Db | null, private rules: Rule[] = []) {
    const m = db?.kvGet('intel:stats') as [string, { mean: number; v: number; sd?: number; n: number; at: number }][] | undefined;
    if (Array.isArray(m)) {
      const start = Math.max(0, m.length - MAX_STATS);
      for (let i = start; i < m.length; i++) {
        const [k, s] = m[i];
        this.stats.set(k, { mean: s.mean, v: s.v, sd: s.sd ?? Math.sqrt(s.v), n: s.n, at: s.at });
      }
    }
    const s = db?.kvGet('intel:seen') as [string, number][] | undefined;
    if (Array.isArray(s)) {
      const sorted = s.slice().sort((a, b) => a[1] - b[1]);
      const start = Math.max(0, sorted.length - MAX_MEMORY);
      for (let i = start; i < sorted.length; i++) this.memory.set(sorted[i][0], sorted[i][1]);
    }
  }

  tick(now = Date.now()) {
    if (!this.rules.length) return;
    let evByKind: Map<CityEvent['kind'], CityEvent[]> | null = null;
    let entByKind: Map<Entity['kind'], Entity[]> | null = null;
    let statsDirty = false;
    let memoryDirty = false;
    const mine = new Map<string, Observation>();

    const getEvByKind = () => {
      if (!evByKind) {
        evByKind = new Map();
        for (const e of this.store.events.values()) {
          let b = evByKind.get(e.kind);
          if (!b) evByKind.set(e.kind, (b = []));
          b.push(e);
        }
      }
      return evByKind;
    };

    const getEntByKind = () => {
      if (!entByKind) {
        entByKind = new Map();
        for (const e of this.store.entities.values()) {
          let b = entByKind.get(e.kind);
          if (!b) entByKind.set(e.kind, (b = []));
          b.push(e);
        }
      }
      return entByKind;
    };

    const c: Ctx = {
      now,
      store: this.store,
      env: (k) => this.store.envs.get(k)?.value as any,
      events: (...kinds) => {
        if (!kinds.length) return [];
        const idx = getEvByKind();
        if (kinds.length === 1) {
          const b = idx.get(kinds[0]);
          return b ? b.slice() : [];
        }
        const out: CityEvent[] = [];
        for (let i = 0; i < kinds.length; i++) {
          const b = idx.get(kinds[i]);
          if (b) for (let j = 0; j < b.length; j++) out.push(b[j]);
        }
        return out;
      },
      entities: (...kinds) => {
        if (!kinds.length) return [];
        const idx = getEntByKind();
        if (kinds.length === 1) {
          const b = idx.get(kinds[0]);
          return b ? b.slice() : [];
        }
        const out: Entity[] = [];
        for (let i = 0; i < kinds.length; i++) {
          const b = idx.get(kinds[i]);
          if (b) for (let j = 0; j < b.length; j++) out.push(b[j]);
        }
        return out;
      },
      baseline: (key, v) => {
        let s = this.stats.get(key);
        const out = s ? { mean: s.mean, sd: s.sd, n: s.n } : { mean: v, sd: 0, n: 0 };
        const prevAt = s ? s.at : 0;
        if (now - prevAt > 55e3) {
          if (!s) {
            s = { mean: v, v: 0, sd: 0, n: 0, at: 0 };
            if (this.stats.size >= MAX_STATS) {
              const oldest = this.stats.keys().next().value;
              if (oldest !== undefined) this.stats.delete(oldest);
            }
          } else {
            this.stats.delete(key);
          }
          const a = Math.max(0.02, 1 / (s.n + 1)), d = v - s.mean;
          s.mean += a * d;
          s.v = (1 - a) * (s.v + a * d * d);
          s.sd = Math.sqrt(s.v);
          s.n++;
          s.at = now;
          this.stats.set(key, s);
          statsDirty = true;
        }
        return out;
      },
      seenBefore: (key, ttl) => {
        const t = this.memory.get(key);
        if (t !== undefined) {
          this.memory.delete(key);
        } else if (this.memory.size >= MAX_MEMORY) {
          const oldest = this.memory.keys().next().value;
          if (oldest !== undefined) this.memory.delete(oldest);
        }
        this.memory.set(key, now);
        memoryDirty = true;
        return t !== undefined && now - t < ttl;
      },
      emit: (o) => {
        const ev = o.evidence;
        const evLen = ev ? ev.length : 0;
        const capLen = evLen > 12 ? 12 : evLen;
        const evidence = new Array<string>(capLen);
        for (let i = 0; i < capLen; i++) evidence[i] = ev![i].id;
        const srcSet = new Set<string>(o.sources);
        if (ev) for (let i = 0; i < evLen; i++) srcSet.add(ev[i].source);
        mine.set(o.id, {
          ...o,
          t: o.t ?? now,
          evidence,
          sources: [...srcSet],
          expires: o.expires ?? now + 90e3,
        });
      },
    };

    for (let i = 0; i < this.rules.length; i++) {
      const r = this.rules[i];
      try { r.run(c); } catch (e) { console.error(`rule ${r.id}:`, e); }
    }

    for (const o of mine.values()) {
      this.store.putObservation(o);
      if (this.written.get(o.id) !== o.text) {
        this.written.delete(o.id);
        if (this.written.size >= MAX_WRITTEN) {
          const oldest = this.written.keys().next().value;
          if (oldest !== undefined) this.written.delete(oldest);
        }
        this.written.set(o.id, o.text);
        try { this.db?.writeObs(this.store.observations.get(o.id)!); } catch { /* history optional */ }
      }
    }

    if (this.memory.size && now - this.lastPrune >= MEMORY_PRUNE_INTERVAL_MS) {
      this.lastPrune = now;
      const cutoff = now - MEMORY_TTL_MS;
      for (const [k, t] of this.memory) {
        if (t < cutoff) {
          this.memory.delete(k);
          memoryDirty = true;
        } else if (t >= cutoff) {
          // If timestamps are monotonic, remaining entries are newer; keep scanning only if out-of-order timestamps could exist.
          break;
        }
      }
    }

    if (statsDirty || memoryDirty) {
      try {
        if (statsDirty) this.db?.kvSet('intel:stats', [...this.stats]);
        if (memoryDirty) this.db?.kvSet('intel:seen', [...this.memory]);
      } catch { /* optional */ }
    }
  }
}
