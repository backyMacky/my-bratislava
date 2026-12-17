import type { CityEvent, Delta, Entity, EntityKind, EnvReading, Observation, SourceHealth } from '../../../shared/model.ts';
import { layerOfEntity, layerOfEvent } from './layers.ts';

type Fn = () => void;
const EMPTY_ENTITIES: ReadonlyMap<string, Entity> = new Map();
const EMPTY_EVENTS: ReadonlyMap<string, CityEvent> = new Map();

/** Client mirror of the server's state, kept in step over Server-Sent Events with O(1) kind/layer indexes and microtask-coalesced notifications. */
export class Live {
  entities = new Map<string, Entity>(); events = new Map<string, CityEvent>(); env = new Map<string, EnvReading>(); obs = new Map<string, Observation>(); health = new Map<string, SourceHealth>();
  skew = 0; connected = false; lastMsg = 0; private es: EventSource | null = null; private wait = 1000;
  onEntity: ((e: Entity, fresh: boolean) => void)[] = []; onDrop: ((id: string) => void)[] = []; onStatic: Fn[] = []; onEvents: ((added: CityEvent[], snapshot: boolean) => void)[] = []; onEnv: ((k: string) => void)[] = []; onObs: Fn[] = []; onState: Fn[] = []; onReset: Fn[] = [];

  // O(1) secondary indexes for entity kinds, UI layers, and 60fps road speed averaging
  private byKind = new Map<EntityKind, Map<string, Entity>>();
  private byLayerEnt = new Map<string, Map<string, Entity>>();
  private entLayerId = new Map<string, string>();
  private byLayerEv = new Map<string, Map<string, CityEvent>>();
  private evLayerId = new Map<string, string>();
  private roadRatios = new Map<string, number>();
  private roadRatioSum = 0;
  private roadRatioOps = 0;

  // Microtask notification coalescing state for bursty SSE 'd' frames
  private flushScheduled = false;
  private pendEnt = new Map<string, boolean>(); // id -> isFresh
  private pendDrop = new Set<string>();
  private pendEnv = new Set<string>();
  private pendEvAdded: CityEvent[] = [];
  private pendEvDirty = false;
  private pendEvSnap = false;
  private pendObsDirty = false;
  private pendStaticDirty = false;

  now() { return Date.now() + this.skew; }
  get<T = any>(k: string): T | undefined { return this.env.get(k)?.value as T; }

  /** O(1) map of all entities of a given kind (e.g. 'venue', 'bikeshare', 'roadsegment'). */
  entitiesOfKind(kind: EntityKind): ReadonlyMap<string, Entity> {
    return this.byKind.get(kind) ?? EMPTY_ENTITIES;
  }
  /** O(1) map of all entities belonging to a UI layer id. */
  entitiesInLayer(layerId: string): ReadonlyMap<string, Entity> {
    return this.byLayerEnt.get(layerId) ?? EMPTY_ENTITIES;
  }
  /** O(1) map of all events belonging to a UI layer id. */
  eventsInLayer(layerId: string): ReadonlyMap<string, CityEvent> {
    return this.byLayerEv.get(layerId) ?? EMPTY_EVENTS;
  }
  /** O(1) count of entities + events belonging to a UI layer id. */
  layerTotal(layerId: string): number {
    return (this.byLayerEnt.get(layerId)?.size ?? 0) + (this.byLayerEv.get(layerId)?.size ?? 0);
  }
  /** O(1) count of events belonging to a UI layer id. */
  layerEventCount(layerId: string): number {
    return this.byLayerEv.get(layerId)?.size ?? 0;
  }
  /** O(1) incremental sum and count of observed roadsegment speed ratios for 60fps sky/traffic updates. */
  roadSpeedStats(): { sum: number; count: number } {
    return { sum: this.roadRatioSum, count: this.roadRatios.size };
  }

  private indexEntity(e: Entity) {
    const prev = this.entities.get(e.id);
    if (prev && prev.kind !== e.kind) {
      this.byKind.get(prev.kind)?.delete(e.id);
      if (prev.kind === 'roadsegment') this.unindexRoadRatio(e.id);
    }
    this.entities.set(e.id, e);
    let km = this.byKind.get(e.kind);
    if (!km) this.byKind.set(e.kind, (km = new Map()));
    km.set(e.id, e);

    const prevLid = this.entLayerId.get(e.id);
    const nextLid = layerOfEntity(e)?.id;
    if (prevLid && prevLid !== nextLid) this.byLayerEnt.get(prevLid)?.delete(e.id);
    if (nextLid) {
      let lm = this.byLayerEnt.get(nextLid);
      if (!lm) this.byLayerEnt.set(nextLid, (lm = new Map()));
      lm.set(e.id, e);
      this.entLayerId.set(e.id, nextLid);
    } else if (prevLid) {
      this.entLayerId.delete(e.id);
    }

    if (e.kind === 'roadsegment') this.syncRoadRatio(e);
  }

  private unindexEntity(id: string): boolean {
    const e = this.entities.get(id);
    if (!e) return false;
    this.entities.delete(id);
    this.byKind.get(e.kind)?.delete(id);
    const lid = this.entLayerId.get(id);
    if (lid) {
      this.byLayerEnt.get(lid)?.delete(id);
      this.entLayerId.delete(id);
    }
    if (e.kind === 'roadsegment') this.unindexRoadRatio(id);
    return true;
  }

  private syncRoadRatio(e: Entity) {
    const r = e.props?.ratio;
    const prev = this.roadRatios.get(e.id);
    if (typeof r === 'number' && Number.isFinite(r)) {
      if (prev !== undefined) this.roadRatioSum += r - prev;
      else this.roadRatioSum += r;
      this.roadRatios.set(e.id, r);
    } else if (prev !== undefined) {
      this.roadRatioSum -= prev;
      this.roadRatios.delete(e.id);
    }
    if ((++this.roadRatioOps & 4095) === 0) {
      let exact = 0;
      for (const v of this.roadRatios.values()) exact += v;
      this.roadRatioSum = exact;
    }
  }

  private unindexRoadRatio(id: string) {
    const prev = this.roadRatios.get(id);
    if (prev !== undefined) {
      this.roadRatioSum -= prev;
      this.roadRatios.delete(id);
      if (this.roadRatios.size === 0) this.roadRatioSum = 0;
    }
  }

  private indexEvent(ev: CityEvent) {
    const prevLid = this.evLayerId.get(ev.id);
    this.events.set(ev.id, ev);
    const nextLid = layerOfEvent(ev)?.id;
    if (prevLid && prevLid !== nextLid) this.byLayerEv.get(prevLid)?.delete(ev.id);
    if (nextLid) {
      let lm = this.byLayerEv.get(nextLid);
      if (!lm) this.byLayerEv.set(nextLid, (lm = new Map()));
      lm.set(ev.id, ev);
      this.evLayerId.set(ev.id, nextLid);
    } else if (prevLid) {
      this.evLayerId.delete(ev.id);
    }
  }

  private unindexEvent(id: string) {
    if (!this.events.delete(id)) return;
    const lid = this.evLayerId.get(id);
    if (lid) {
      this.byLayerEv.get(lid)?.delete(id);
      this.evLayerId.delete(id);
    }
  }

  /** A hidden tab holds no stream: it is a request that never ends, and nobody is watching. Visible again, it reconnects and the server's snapshot brings it up to date. */
  private hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
  private watching = false;
  private watchVisibility() {
    if (this.watching || typeof document === 'undefined') return; this.watching = true;
    document.addEventListener('visibilitychange', () => {
      if (this.hidden()) { const es = this.es; this.es = null; es?.close(); this.state(false); }
      else if (!this.es) { this.wait = 1000; this.start(); }
    });
  }
  start() {
    this.watchVisibility(); if (this.hidden()) { this.es?.close(); this.es = null; return; }
    this.es?.close(); const es = (this.es = new EventSource('/api/stream')); this.lastMsg = Date.now();
    es.addEventListener('s', (m) => { this.wait = 1000; this.snapshot(JSON.parse((m as MessageEvent).data)); this.state(true); });
    es.addEventListener('d', (m) => { this.lastMsg = Date.now(); this.enqueueDelta(JSON.parse((m as MessageEvent).data)); });
    es.addEventListener('t', (m) => { this.lastMsg = Date.now(); this.clock(+(m as MessageEvent).data); });
    es.onerror = () => { this.state(false); es.close(); if (this.es !== es) return; this.es = null; setTimeout(() => { if (!this.es) this.start(); }, this.wait * (0.8 + Math.random() * 0.4)); this.wait = Math.min(30000, this.wait * 1.8); };
    if (!this.dog) this.dog = setInterval(() => { if (this.es && Date.now() - this.lastMsg > 45000) { this.state(false); this.es.close(); this.start(); } }, 10000);
  }
  private dog: any = 0;
  private state(c: boolean) { if (c !== this.connected) { this.connected = c; for (let i = 0; i < this.onState.length; i++) this.onState[i](); } }
  private clock(t: number) { const s = t - Date.now(); this.skew = this.skew ? this.skew * 0.9 + s * 0.1 : s; }

  private snapshot(d: Delta) {
    this.resetPending();
    const up = d.up ?? [];
    const keep = new Set<string>();
    for (let i = 0; i < up.length; i++) keep.add(up[i].id);
    for (const id of [...this.entities.keys()]) {
      if (!keep.has(id)) {
        this.unindexEntity(id);
        for (let i = 0; i < this.onDrop.length; i++) this.onDrop[i](id);
      }
    }
    this.events.clear(); this.byLayerEv.clear(); this.evLayerId.clear();
    this.obs.clear(); this.env.clear();
    this.lastMsg = Date.now();
    this.applyDelta(d, true);
  }

  /** Apply a single Delta immediately and synchronously notify subscribers. */
  applyDelta(d: Delta, snap = false) {
    this.ingest(d, snap);
    this.flush();
  }
  delta(d: Delta, snap = false) { this.applyDelta(d, snap); }

  /** Apply a batch of Deltas in one pass, deduplicating per-entity/key work and firing each subscriber group at most once. */
  applyBatch(deltas: Delta[]) {
    for (let i = 0; i < deltas.length; i++) this.ingest(deltas[i], false);
    this.flush();
  }

  /** Mutate store state & indexes synchronously and coalesce subscriber notifications across bursty SSE messages via microtask. */
  enqueueDelta(d: Delta) {
    this.ingest(d, false);
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      queueMicrotask(() => this.flush());
    }
  }

  private resetPending() {
    this.pendEnt.clear(); this.pendDrop.clear(); this.pendEnv.clear();
    this.pendEvAdded.length = 0; this.pendEvDirty = false; this.pendEvSnap = false;
    this.pendObsDirty = false; this.pendStaticDirty = false;
  }

  private ingest(d: Delta, snap: boolean) {
    this.clock(d.now);
    const up = d.up;
    if (up) {
      for (let i = 0; i < up.length; i++) {
        const e = up[i];
        this.indexEntity(e);
        this.pendDrop.delete(e.id);
        this.pendEnt.set(e.id, true);
        this.pendStaticDirty = true;
      }
    }
    const patch = d.patch;
    if (patch) {
      for (let i = 0; i < patch.length; i++) {
        const p = patch[i] as Record<string, any>;
        const e = this.entities.get(p.id);
        if (!e) continue;
        let kindOrSrcChanged = false;
        for (const k in p) {
          if (k === 'id' || !Object.prototype.hasOwnProperty.call(p, k)) continue;
          const v = p[k];
          if (k === 'kind' || k === 'source') kindOrSrcChanged = true;
          if (v === null) delete (e as any)[k];
          else (e as any)[k] = v;
        }
        if (kindOrSrcChanged) this.indexEntity(e);
        else if (e.kind === 'roadsegment' && p.props !== undefined) this.syncRoadRatio(e);
        if (!this.pendEnt.get(e.id)) this.pendEnt.set(e.id, false);
        if (p.props !== undefined || p.lat !== undefined) this.pendStaticDirty = true;
      }
    }
    const del = d.del;
    if (del) {
      for (let i = 0; i < del.length; i++) {
        const id = del[i];
        if (this.unindexEntity(id)) {
          this.pendEnt.delete(id);
          this.pendDrop.add(id);
          this.pendStaticDirty = true;
        }
      }
    }
    const ev = d.ev, evDel = d.evDel;
    if (ev) {
      for (let i = 0; i < ev.length; i++) {
        const e = ev[i];
        if (!this.events.has(e.id)) this.pendEvAdded.push(e);
        this.indexEvent(e);
      }
    }
    if (evDel) {
      for (let i = 0; i < evDel.length; i++) this.unindexEvent(evDel[i]);
    }
    if (ev || evDel || snap) {
      this.pendEvDirty = true;
      if (snap) this.pendEvSnap = true;
    }
    const env = d.env;
    if (env) {
      for (let i = 0; i < env.length; i++) {
        const r = env[i];
        this.env.set(r.key, r);
        this.pendEnv.add(r.key);
      }
    }
    const obs = d.obs, obsDel = d.obsDel;
    if (obs) for (let i = 0; i < obs.length; i++) this.obs.set(obs[i].id, obs[i]);
    if (obsDel) for (let i = 0; i < obsDel.length; i++) this.obs.delete(obsDel[i]);
    if (obs || obsDel || snap) this.pendObsDirty = true;
    const health = d.health;
    if (health) for (let i = 0; i < health.length; i++) this.health.set(health[i].id, health[i]);
  }

  /** Immediately flush any coalesced subscriber notifications. */
  flush() {
    this.flushScheduled = false;
    if (this.pendDrop.size > 0) {
      for (const id of this.pendDrop) {
        for (let i = 0; i < this.onDrop.length; i++) this.onDrop[i](id);
      }
      this.pendDrop.clear();
    }
    if (this.pendEnt.size > 0) {
      for (const [id, fresh] of this.pendEnt) {
        const e = this.entities.get(id);
        if (e) for (let i = 0; i < this.onEntity.length; i++) this.onEntity[i](e, fresh);
      }
      this.pendEnt.clear();
    }
    if (this.pendEvDirty) {
      const added: CityEvent[] = [];
      if (this.pendEvAdded.length) {
        const seen = new Set<string>();
        for (let i = 0; i < this.pendEvAdded.length; i++) {
          const id = this.pendEvAdded[i].id;
          if (seen.has(id)) continue;
          const cur = this.events.get(id);
          if (cur) {
            seen.add(id);
            added.push(cur);
          }
        }
      }
      const snap = this.pendEvSnap;
      this.pendEvAdded.length = 0;
      this.pendEvDirty = false;
      this.pendEvSnap = false;
      for (let i = 0; i < this.onEvents.length; i++) this.onEvents[i](added, snap);
    }
    if (this.pendEnv.size > 0) {
      for (const key of this.pendEnv) {
        for (let i = 0; i < this.onEnv.length; i++) this.onEnv[i](key);
      }
      this.pendEnv.clear();
    }
    if (this.pendObsDirty) {
      this.pendObsDirty = false;
      for (let i = 0; i < this.onObs.length; i++) this.onObs[i]();
    }
    if (this.pendStaticDirty) {
      this.pendStaticDirty = false;
      for (let i = 0; i < this.onStatic.length; i++) this.onStatic[i]();
    }
  }
}
