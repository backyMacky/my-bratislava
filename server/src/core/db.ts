import Database from 'better-sqlite3';
import { gunzipSync, gzipSync } from 'node:zlib';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { CITY } from '../../../shared/city.ts';
import type { CityEvent, Observation, SourceHealth } from '../../../shared/model.ts';
import type { Store } from './store.ts';

/** [id, kind, lat, lon, alt, heading, speed, label, color] */
export type FrameRow = [string, string, number, number, number, number, number, string, string];

const round5 = (n: number) => (n < 0 ? -Math.round(-n * 1e5) : Math.round(n * 1e5)) / 1e5;
const round1 = (n: number) => (n < 0 ? -Math.round(-n * 10) : Math.round(n * 10)) / 10;

let cachedNoHistoryArr: string[] | undefined;
let cachedNoHistorySet = new Set<string>();
function isHistoryExcludedFast(source: string): boolean {
  const arr = CITY.noHistory;
  if (!arr || !arr.length) return false;
  if (arr !== cachedNoHistoryArr) {
    cachedNoHistoryArr = arr;
    cachedNoHistorySet = new Set(arr);
  }
  return cachedNoHistorySet.has(source);
}

export class Db {
  db: Database.Database;
  private stmts: {
    insFrame: Database.Statement;
    selFrames: Database.Statement;
    selBlock: Database.Statement;
    selRange: Database.Statement;
    selDensity: Database.Statement;
    upEvent: Database.Statement;
    touchEvent: Database.Statement;
    insEnv: Database.Statement;
    selEventsBetween: Database.Statement;
    selEnvAt: Database.Statement;
    insObs: Database.Statement;
    selObsBetween: Database.Statement;
    selKv: Database.Statement;
    insKv: Database.Statement;
    upHealth: Database.Statement;
    selHealth: Database.Statement;
    delFrames: Database.Statement;
    delEvents: Database.Statement;
    delEnv: Database.Statement;
    delObs: Database.Statement;
    delKv: Database.Statement;
  };
  private writeEventsTx: (store: Store, seen: Map<string, string>, now: number) => void;
  private pruneTx: (frameCutoffSec: number, eventCutoffMs: number, now: number) => void;
  private eventJson = new WeakMap<CityEvent, string>();
  private envWritten = new Map<string, number>();

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('temp_store = MEMORY');
    this.db.pragma('journal_size_limit = 16777216');
    this.db.pragma('cache_size = -8000');
    if (path !== ':memory:') this.db.pragma('mmap_size = 67108864');
    this.db.exec(`
      create table if not exists frames(t integer primary key, n integer, body blob);
      create table if not exists events(id text primary key, kind text, source text, t integer, start integer, stop integer, lat real, lon real, first_seen integer, last_seen integer, body text);
      create index if not exists events_seen on events(last_seen);
      create index if not exists events_first on events(first_seen desc);
      create table if not exists env(key text, t integer, body text, primary key(key, t)) without rowid;
      create index if not exists env_t on env(t);
      create table if not exists obs(id text, t integer, body text, primary key(id, t)) without rowid;
      create index if not exists obs_t on obs(t);
      create table if not exists kv(k text primary key, v text, exp integer);
      create table if not exists health(id text primary key, last_success integer, latency real, newest integer, ok integer default 0, fail integer default 0);
    `);
    this.stmts = {
      insFrame: this.db.prepare('insert or replace into frames values(?,?,?)'),
      selFrames: this.db.prepare('select t, body from frames where t between ? and ? order by t limit ?'),
      selBlock: this.db.prepare('select t, body from frames where t >= ? and t < ? order by t limit ?'),
      selRange: this.db.prepare('select min(t) a, max(t) b, count(*) n from frames'),
      selDensity: this.db.prepare('select (t/?)*? as t, cast(avg(n) as int) as n from frames group by 1 order by 1'),
      upEvent: this.db.prepare(`insert into events values(@id,@kind,@source,@t,@start,@stop,@lat,@lon,@now,@now,@body)
        on conflict(id) do update set last_seen=@now, body=@body, start=@start, stop=@stop`),
      touchEvent: this.db.prepare('update events set last_seen=? where id=?'),
      insEnv: this.db.prepare('insert or ignore into env values(?,?,?)'),
      selEventsBetween: this.db.prepare('select body from events where first_seen <= ? and last_seen >= ? order by first_seen desc limit ?'),
      selEnvAt: this.db.prepare('select e.body from env e join (select key, max(t) t from env where t <= ? group by key) m on e.key=m.key and e.t=m.t'),
      insObs: this.db.prepare('insert or replace into obs values(?,?,?)'),
      selObsBetween: this.db.prepare('select body from obs where t between ? and ? order by t desc limit 300'),
      selKv: this.db.prepare('select v, exp from kv where k=?'),
      insKv: this.db.prepare('insert or replace into kv values(?,?,?)'),
      upHealth: this.db.prepare(`insert into health(id,last_success,latency,newest,ok,fail) values(@id,@s,@l,@n,@ok,@f)
        on conflict(id) do update set last_success=coalesce(@s,last_success), latency=coalesce(@l,latency), newest=coalesce(@n,newest), ok=ok+@ok, fail=fail+@f`),
      selHealth: this.db.prepare('select * from health'),
      delFrames: this.db.prepare('delete from frames where t < ?'),
      delEvents: this.db.prepare('delete from events where last_seen < ?'),
      delEnv: this.db.prepare('delete from env where t < ?'),
      delObs: this.db.prepare('delete from obs where t < ?'),
      delKv: this.db.prepare('delete from kv where exp is not null and exp < ?'),
    };
    this.writeEventsTx = this.db.transaction((store: Store, seen: Map<string, string>, now: number) => {
      const { upEvent, touchEvent, insEnv } = this.stmts;
      for (const e of store.events.values()) {
        let body = this.eventJson.get(e);
        if (body === undefined) {
          body = JSON.stringify(e);
          this.eventJson.set(e, body);
        }
        if (seen.get(e.id) === body) {
          touchEvent.run(now, e.id);
          continue;
        }
        seen.set(e.id, body);
        upEvent.run({ id: e.id, kind: e.kind, source: e.source, t: e.t, start: e.start ?? null, stop: e.end ?? null, lat: e.lat ?? null, lon: e.lon ?? null, now, body });
      }
      for (const id of seen.keys()) if (!store.events.has(id)) seen.delete(id);
      for (const r of store.envs.values()) {
        if (this.envWritten.get(r.key) === r.t) continue;
        insEnv.run(r.key, r.t, JSON.stringify(r));
        if (this.envWritten.size >= 256) this.envWritten.delete(this.envWritten.keys().next().value!);
        this.envWritten.set(r.key, r.t);
      }
    });
    this.pruneTx = this.db.transaction((frameCutoffSec: number, eventCutoffMs: number, now: number) => {
      this.stmts.delFrames.run(frameCutoffSec);
      this.stmts.delEvents.run(eventCutoffMs);
      this.stmts.delEnv.run(eventCutoffMs);
      this.stmts.delObs.run(eventCutoffMs);
      this.stmts.delKv.run(now);
      for (const [k, t] of this.envWritten) if (t < eventCutoffMs) this.envWritten.delete(k);
    });
  }

  writeFrame(store: Store, t = Date.now()) {
    const rows: FrameRow[] = [];
    const maxAge = 15 * 60e3;
    for (const e of store.moving()) {
      if (t - e.t >= maxAge || isHistoryExcludedFast(e.source)) continue;
      const color = e.props.color;
      rows.push([
        e.id,
        e.kind,
        round5(e.lat),
        round5(e.lon),
        Math.round(e.alt ?? 0),
        Math.round(e.heading ?? -1),
        round1(e.speed ?? 0),
        e.label,
        typeof color === 'string' ? color : color == null ? '' : String(color),
      ]);
    }
    if (rows.length) this.stmts.insFrame.run(Math.round(t / 1000), rows.length, gzipSync(JSON.stringify(rows), { level: 4 }));
    return rows.length;
  }

  frames(from: number, to: number, maxN = 400): { t: number; rows: FrameRow[] }[] {
    const r = this.stmts.selFrames.all(Math.floor(from / 1000), Math.ceil(to / 1000), maxN) as { t: number; body: Buffer }[];
    const out = new Array<{ t: number; rows: FrameRow[] }>(r.length);
    for (let i = 0; i < r.length; i++) {
      const x = r[i];
      out[i] = { t: x.t * 1000, rows: JSON.parse(gunzipSync(x.body).toString('utf8')) };
    }
    return out;
  }

  /** Raw gzipped frames of one five-minute block, oldest first. */
  block(b: number, n = 24) {
    return this.stmts.selBlock.all(b * 300, b * 300 + 300, n) as { t: number; body: Buffer }[];
  }

  range() {
    const r = this.stmts.selRange.get() as { a: number | null; b: number | null; n: number };
    return { from: (r.a ?? 0) * 1000, to: (r.b ?? 0) * 1000, frames: r.n };
  }

  density(buckets = 96) {
    const { from, to } = this.range();
    if (!to) return [];
    const w = Math.max(1, Math.ceil((to - from) / 1000 / buckets));
    return this.stmts.selDensity.all(w, w) as { t: number; n: number }[];
  }

  writeEvents(store: Store, seen: Map<string, string>) {
    this.writeEventsTx(store, seen, Date.now());
  }

  eventsBetween(from: number, to: number, limit = 1500) {
    const rows = this.stmts.selEventsBetween.all(to, from, limit) as { body: string }[];
    const out = new Array<CityEvent>(rows.length);
    for (let i = 0; i < rows.length; i++) out[i] = JSON.parse(rows[i].body);
    return out;
  }

  envAt(t: number) {
    const rows = this.stmts.selEnvAt.all(t) as { body: string }[];
    const out = new Array<unknown>(rows.length);
    for (let i = 0; i < rows.length; i++) out[i] = JSON.parse(rows[i].body);
    return out;
  }

  writeObs(o: Observation) {
    this.stmts.insObs.run(o.id, o.t, JSON.stringify(o));
  }

  obsBetween(from: number, to: number) {
    const rows = this.stmts.selObsBetween.all(from, to) as { body: string }[];
    const out = new Array<Observation>(rows.length);
    for (let i = 0; i < rows.length; i++) out[i] = JSON.parse(rows[i].body);
    return out;
  }

  kvGetEntry(k: string): { v: any; exp: number | null } | undefined {
    const r = this.stmts.selKv.get(k) as { v: string; exp: number | null } | undefined;
    if (!r || (r.exp && r.exp < Date.now())) return undefined;
    return { v: JSON.parse(r.v), exp: r.exp ?? null };
  }

  kvGet(k: string) {
    return this.kvGetEntry(k)?.v;
  }

  kvSet(k: string, v: unknown, ttl?: number) {
    this.stmts.insKv.run(k, JSON.stringify(v ?? null), ttl ? Date.now() + ttl : null);
  }

  writeHealth(h: SourceHealth, ok: boolean) {
    this.stmts.upHealth.run({
      id: h.id,
      s: h.lastSuccess ?? null,
      l: h.latencyMs ?? null,
      n: h.newestObservation ?? null,
      ok: ok ? 1 : 0,
      f: ok ? 0 : 1,
    });
  }

  health() {
    return this.stmts.selHealth.all() as any[];
  }

  prune(frameHours: number, eventDays: number) {
    const now = Date.now();
    this.pruneTx(Math.floor((now - frameHours * 3600e3) / 1000), now - eventDays * 86400e3, now);
  }

  close() {
    this.db.close();
  }
}
