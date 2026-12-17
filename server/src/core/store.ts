import { MOVING, type CityEvent, type Delta, type Entity, type EntityPatch, type EnvReading, type Observation, type SourceHealth } from '../../../shared/model.ts';
import { GridIndex } from './spatial.ts';

const HOT = ['lat', 'lon', 'alt', 'heading', 'speed', 't', 'label', 'basis', 'expires', 'kind'] as const;
type Listener = (d: Delta) => void;
const propIsEnum = Object.prototype.propertyIsEnumerable;

const okPos = (lat: unknown, lon: unknown) =>
  typeof lat === 'number' && typeof lon === 'number' && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;

const isJsonIgnorable = (v: unknown) => v === undefined || typeof v === 'function' || typeof v === 'symbol';

/**
 * Zero-allocation structural equality matching JSON value semantics:
 * - non-finite numbers (`NaN`, `±Infinity`) equate to `null` (as in `JSON.stringify`)
 * - `undefined` array slots equate to `null`; `undefined` object properties are ignored
 * - falls back to `JSON.stringify` only for objects defining custom `toJSON()`
 */
export function jsonEqual(a: unknown, b: unknown): boolean {
  const na = typeof a === 'number' && !Number.isFinite(a) ? null : a;
  const nb = typeof b === 'number' && !Number.isFinite(b) ? null : b;
  if (na === nb) return true;
  if (na == null || nb == null || typeof na !== 'object' || typeof nb !== 'object') return false;
  const arrA = Array.isArray(na), arrB = Array.isArray(nb);
  if (arrA !== arrB) return false;
  if (arrA) {
    const la = (na as unknown[]).length;
    if (la !== (nb as unknown[]).length) return false;
    for (let i = 0; i < la; i++) {
      const va = isJsonIgnorable((na as unknown[])[i]) ? null : (na as unknown[])[i];
      const vb = isJsonIgnorable((nb as unknown[])[i]) ? null : (nb as unknown[])[i];
      if (!jsonEqual(va, vb)) return false;
    }
    return true;
  }
  if (typeof (na as { toJSON?: unknown }).toJSON === 'function' || typeof (nb as { toJSON?: unknown }).toJSON === 'function') {
    return JSON.stringify(na) === JSON.stringify(nb);
  }
  const oa = na as Record<string, unknown>, ob = nb as Record<string, unknown>;
  const ka = Object.keys(oa), kb = Object.keys(ob);
  let countA = 0;
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i], va = oa[k];
    if (isJsonIgnorable(va)) continue;
    countA++;
    if (!propIsEnum.call(ob, k)) return false;
    const vb = ob[k];
    if (isJsonIgnorable(vb) || !jsonEqual(va, vb)) return false;
  }
  if (kb.length === countA) return true;
  let countB = 0;
  for (let i = 0; i < kb.length; i++) {
    if (!isJsonIgnorable(ob[kb[i]])) countB++;
  }
  return countA === countB;
}

/** In-memory truth. Adapters write, the hub drains coalesced deltas. */
export class Store {
  entities = new Map<string, Entity>();
  events = new Map<string, CityEvent>();
  envs = new Map<string, EnvReading>();
  observations = new Map<string, Observation>();
  health = new Map<string, SourceHealth>();
  entityIndex = new GridIndex<Entity>();
  eventIndex = new GridIndex<CityEvent>();
  /** events first seen after warm-up, newest last (feed candidates) */
  newEvents: CityEvent[] = [];

  private entityScope = new Map<string, Map<string, Set<string>>>();
  private eventScope = new Map<string, Map<string, Set<string>>>();
  private movingEntities = new Map<string, Entity>();
  private expiringEntities = new Map<string, number>();
  private expiringEvents = new Map<string, number>();
  private dirtyNew = new Set<string>();
  private dirtyPatch = new Map<string, EntityPatch>();
  private dirtyDel = new Set<string>();
  private evDirty = new Set<string>();
  private evDel = new Set<string>();
  private envDirty = new Set<string>();
  private obsDirty = new Set<string>();
  private obsDel = new Set<string>();
  private healthDirty = new Set<string>();
  private listeners = new Set<Listener>();
  startedAt = Date.now();

  private syncEntityAux(id: string, prev: Entity | undefined, next: Entity) {
    if (MOVING.has(next.kind)) this.movingEntities.set(id, next);
    else if (prev && MOVING.has(prev.kind)) this.movingEntities.delete(id);
    if (next.expires) this.expiringEntities.set(id, next.expires);
    else if (prev?.expires) this.expiringEntities.delete(id);
  }

  setEntities(source: string, scope: string, list: Entity[]) {
    let scopes = this.entityScope.get(source);
    if (!scopes) this.entityScope.set(source, (scopes = new Map()));
    const prev = scopes.get(scope), next = new Set<string>();
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (this.putEntity(e)) next.add(e.id);
    }
    if (prev) for (const id of prev) if (!next.has(id)) this.dropEntity(id);
    scopes.set(scope, next);
  }

  putEntity(e: Entity): boolean {
    if (!okPos(e.lat, e.lon)) return false;
    const p = this.entities.get(e.id);
    if (!p) {
      this.entities.set(e.id, e);
      this.syncEntityAux(e.id, undefined, e);
      this.entityIndex.put(e.id, e.lat, e.lon, e);
      this.dirtyDel.delete(e.id);
      this.dirtyNew.add(e.id);
      return true;
    }
    if (this.dirtyNew.has(e.id)) {
      this.entities.set(e.id, e);
      this.syncEntityAux(e.id, p, e);
      this.entityIndex.put(e.id, e.lat, e.lon, e);
      return true;
    }
    // Monomorphic scalar fast-check before dynamic property patching
    const scalarSame =
      p.lat === e.lat &&
      p.lon === e.lon &&
      p.alt === e.alt &&
      p.heading === e.heading &&
      p.speed === e.speed &&
      p.t === e.t &&
      p.label === e.label &&
      p.basis === e.basis &&
      p.expires === e.expires &&
      p.kind === e.kind;
    const propsSame = jsonEqual(p.props, e.props);
    if (scalarSame && propsSame && p.source === e.source) return true;

    let patch = this.dirtyPatch.get(e.id) as Record<string, unknown> | undefined;
    let changed = false;
    if (!scalarSame) {
      for (let i = 0; i < HOT.length; i++) {
        const k = HOT[i];
        if (p[k] !== e[k]) {
          (patch ??= { id: e.id })[k] = e[k] ?? null;
          changed = true;
        }
      }
    }
    if (!propsSame) {
      (patch ??= { id: e.id }).props = e.props;
      changed = true;
    }
    this.entities.set(e.id, e);
    this.syncEntityAux(e.id, p, e);
    this.entityIndex.put(e.id, e.lat, e.lon, e);
    if (changed) this.dirtyPatch.set(e.id, patch as EntityPatch);
    return true;
  }

  dropEntity(id: string) {
    const prev = this.entities.get(id);
    if (!prev) return;
    this.entities.delete(id);
    if (MOVING.has(prev.kind)) this.movingEntities.delete(id);
    if (prev.expires) this.expiringEntities.delete(id);
    this.entityIndex.del(id);
    this.dirtyPatch.delete(id);
    if (!this.dirtyNew.delete(id)) this.dirtyDel.add(id);
  }

  setEvents(source: string, scope: string, list: CityEvent[]) {
    let scopes = this.eventScope.get(source);
    if (!scopes) this.eventScope.set(source, (scopes = new Map()));
    const prev = scopes.get(scope), next = new Set<string>();
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      this.putEvent(e);
      next.add(e.id);
    }
    if (prev) for (const id of prev) if (!next.has(id)) this.dropEvent(id);
    scopes.set(scope, next);
  }

  putEvent(e: CityEvent) {
    if (e.lat != null && !okPos(e.lat, e.lon)) { e = { ...e }; delete e.lat; delete e.lon; }
    const p = this.events.get(e.id);
    if (p && jsonEqual(p, e)) return;
    // Keep a copy that owns its strings. A title cut from a feed can share that feed's whole text in memory, and an
    // event stays for days: without this, every poll that brought a new event kept its entire download alive.
    e = JSON.parse(JSON.stringify(e));
    this.events.set(e.id, e);
    if (e.expires) this.expiringEvents.set(e.id, e.expires);
    else if (p?.expires) this.expiringEvents.delete(e.id);
    if (e.lat != null) this.eventIndex.put(e.id, e.lat, e.lon!, e); else this.eventIndex.del(e.id);
    this.evDel.delete(e.id); this.evDirty.add(e.id);
    if (!p) { this.newEvents.push(e); if (this.newEvents.length > 2000) this.newEvents.splice(0, 1000); }
  }

  dropEvent(id: string) {
    const prev = this.events.get(id);
    if (!prev) return;
    this.events.delete(id);
    if (prev.expires) this.expiringEvents.delete(id);
    this.eventIndex.del(id); this.evDirty.delete(id); this.evDel.add(id);
  }

  setEnv(r: EnvReading) {
    const p = this.envs.get(r.key);
    if (p && p.source === r.source && p.basis === r.basis && jsonEqual(p.value, r.value)) {
      p.t = r.t;
      return;
    }
    this.envs.set(r.key, r); this.envDirty.add(r.key);
  }

  putObservation(o: Observation) {
    const p = this.observations.get(o.id);
    if (p && p.text === o.text) { p.expires = o.expires; return; }
    if (p) o.t = p.t; // same phenomenon, refined wording: keep its place in the feed
    this.observations.set(o.id, o); this.obsDel.delete(o.id); this.obsDirty.add(o.id);
  }
  dropObservation(id: string) { if (this.observations.delete(id)) { this.obsDirty.delete(id); this.obsDel.add(id); } }

  setHealth(h: SourceHealth) {
    const p = this.health.get(h.id);
    if (p && jsonEqual(p, h)) return;
    this.health.set(h.id, h);
    this.healthDirty.add(h.id);
  }

  countBy(source: string) {
    let entities = 0, events = 0;
    const ens = this.entityScope.get(source);
    if (ens) for (const v of ens.values()) entities += v.size;
    const evs = this.eventScope.get(source);
    if (evs) for (const v of evs.values()) events += v.size;
    return { entities, events };
  }

  sweep(now = Date.now()) {
    for (const [id, exp] of this.expiringEntities) if (exp < now) this.dropEntity(id);
    for (const [id, exp] of this.expiringEvents) if (exp < now) this.dropEvent(id);
    for (const [id, o] of this.observations) if (o.expires && o.expires < now) this.dropObservation(id);
  }

  snapshot(): Delta {
    return {
      now: Date.now(), up: [...this.entities.values()], ev: [...this.events.values()], env: [...this.envs.values()],
      obs: [...this.observations.values()], health: [...this.health.values()],
    };
  }

  drain(): Delta | null {
    if (
      !this.dirtyNew.size && !this.dirtyPatch.size && !this.dirtyDel.size &&
      !this.evDirty.size && !this.evDel.size && !this.envDirty.size &&
      !this.obsDirty.size && !this.obsDel.size && !this.healthDirty.size
    ) return null;

    const d: Delta = { now: Date.now() };
    let hasFields = false;
    if (this.dirtyNew.size) {
      const up: Entity[] = [];
      for (const id of this.dirtyNew) { const e = this.entities.get(id); if (e) up.push(e); }
      this.dirtyNew.clear();
      if (up.length) { d.up = up; hasFields = true; }
    }
    if (this.dirtyPatch.size) {
      d.patch = [...this.dirtyPatch.values()];
      this.dirtyPatch.clear();
      hasFields = true;
    }
    if (this.dirtyDel.size) {
      d.del = [...this.dirtyDel];
      this.dirtyDel.clear();
      hasFields = true;
    }
    if (this.evDirty.size) {
      const ev: CityEvent[] = [];
      for (const id of this.evDirty) { const e = this.events.get(id); if (e) ev.push(e); }
      this.evDirty.clear();
      if (ev.length) { d.ev = ev; hasFields = true; }
    }
    if (this.evDel.size) {
      d.evDel = [...this.evDel];
      this.evDel.clear();
      hasFields = true;
    }
    if (this.envDirty.size) {
      const env: EnvReading[] = [];
      for (const k of this.envDirty) { const r = this.envs.get(k); if (r) env.push(r); }
      this.envDirty.clear();
      if (env.length) { d.env = env; hasFields = true; }
    }
    if (this.obsDirty.size) {
      const obs: Observation[] = [];
      for (const id of this.obsDirty) { const o = this.observations.get(id); if (o) obs.push(o); }
      this.obsDirty.clear();
      if (obs.length) { d.obs = obs; hasFields = true; }
    }
    if (this.obsDel.size) {
      d.obsDel = [...this.obsDel];
      this.obsDel.clear();
      hasFields = true;
    }
    if (this.healthDirty.size) {
      const health: SourceHealth[] = [];
      for (const id of this.healthDirty) { const h = this.health.get(id); if (h) health.push(h); }
      this.healthDirty.clear();
      if (health.length) { d.health = health; hasFields = true; }
    }
    return hasFields ? d : null;
  }

  onDelta(fn: Listener) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  flush() { const d = this.drain(); if (d) for (const l of this.listeners) l(d); }

  moving(): IterableIterator<Entity> { return this.movingEntities.values(); }
}
