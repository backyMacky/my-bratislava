import { createHash, randomBytes } from 'node:crypto';
import { MPS_PER_KNOT, ts, type AdapterContext } from '../../core/adapter.ts';
import type { Entity } from '../../../../shared/model.ts';
import { CITY } from '../../../../shared/city.ts';

/** The water ships are followed on: [south, west, north, east]. A city names it in city.json (the harbor and its approaches); without that, its bounds. */
export const SEA: readonly [number, number, number, number] = CITY.sea ?? [CITY.bounds.south, CITY.bounds.west, CITY.bounds.north, CITY.bounds.east];
export const MAX_AIS_AGE_MS = 65 * 60e3;
export const MAX_ID_CACHE = 4096;

export interface Static { name?: string; type?: number; length?: number; beam?: number; dest?: string; call?: string; imo?: number; draught?: number; t?: number }
export interface Fix { mmsi: string; lat: number; lon: number; sog?: number; cog?: number; hdg?: number; nav?: number; t: number }

/** ITU-R M.1371 navigational statuses; 15 means "not defined" and is intentionally omitted. */
const NAV: Record<number, string> = {
  0: 'Under way', 1: 'At anchor', 2: 'Not under command', 3: 'Restricted maneuverability', 4: 'Constrained by draft', 5: 'Moored',
  6: 'Aground', 7: 'Fishing', 8: 'Under sail', 9: 'High-speed craft', 10: 'Wing in ground',
  11: 'Towing astern', 12: 'Pushing ahead or towing alongside', 14: 'Distress beacon active',
};
const BOXES = /^(MSC|MAERSK|COSCO|EVER |OOCL|CMA CGM|ZIM|ONE |YM |HAPAG|APL |HMM)/i;
const RIVER_CRUISE = /\b(VIKING|A-?ROSA|AMA[A-Z]{3,}|AVALON|SCENIC|EMERALD|NICKO|VIVA |RIVERSIDE|CRYSTAL |DANUBE|RIVER )/i;

/** Maritime Identification Digits (MID) → flag state for European Danube riparian states and major maritime registries. */
const MID_COUNTRY: Readonly<Record<string, string>> = {
  '203': 'Austria', '205': 'Belgium', '207': 'Bulgaria', '209': 'Cyprus', '210': 'Cyprus', '211': 'Germany', '212': 'Cyprus',
  '218': 'Germany', '219': 'Denmark', '220': 'Denmark', '224': 'Spain', '225': 'Spain', '226': 'France', '227': 'France', '228': 'France',
  '229': 'Malta', '230': 'Finland', '232': 'United Kingdom', '233': 'United Kingdom', '234': 'United Kingdom', '235': 'United Kingdom',
  '237': 'Greece', '238': 'Croatia', '239': 'Greece', '240': 'Greece', '241': 'Greece', '242': 'Morocco', '243': 'Hungary',
  '244': 'Netherlands', '245': 'Netherlands', '246': 'Netherlands', '247': 'Italy', '248': 'Malta', '249': 'Malta', '250': 'Ireland',
  '253': 'Luxembourg', '255': 'Portugal', '256': 'Malta', '257': 'Norway', '258': 'Norway', '259': 'Norway', '261': 'Poland',
  '263': 'Portugal', '264': 'Romania', '265': 'Sweden', '266': 'Sweden', '267': 'Slovakia', '269': 'Switzerland', '270': 'Czechia',
  '271': 'Turkey', '272': 'Ukraine', '275': 'Latvia', '276': 'Estonia', '277': 'Lithuania', '278': 'Slovenia', '279': 'Serbia',
  '303': 'United States', '311': 'Bahamas', '316': 'Canada', '338': 'United States', '351': 'Panama', '352': 'Panama', '353': 'Panama',
  '354': 'Panama', '355': 'Panama', '356': 'Panama', '357': 'Panama', '366': 'United States', '367': 'United States', '368': 'United States',
  '369': 'United States', '370': 'Panama', '371': 'Panama', '372': 'Panama', '373': 'Panama', '374': 'Panama', '538': 'Marshall Islands', '636': 'Liberia',
};

/** Fast 9-digit ship MMSI check (`200000000`..`799999999`), excluding shore stations (`00`), SAR aircraft (`111`), and aids to navigation (`99`). */
export function isValidShipMmsi(mmsi: string): boolean {
  if (mmsi.length !== 9) return false;
  const first = mmsi.charCodeAt(0);
  if (first < 50 || first > 55) return false; // '2'..'7'
  for (let i = 1; i < 9; i++) {
    const c = mmsi.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

export function normalizeMmsi(raw: unknown): string | undefined {
  if (raw == null || raw === '') return undefined;
  const s = typeof raw === 'number' ? (Number.isInteger(raw) && raw > 0 ? String(raw) : '') : String(raw).trim();
  if (!s || s.length > 9) return undefined;
  const padded = s.length === 9 ? s : s.padStart(9, '0');
  return isValidShipMmsi(padded) ? padded : undefined;
}

export function mmsiCountry(mmsi: string): string | undefined {
  return isValidShipMmsi(mmsi) ? MID_COUNTRY[mmsi.slice(0, 3)] : undefined;
}

/** Fast numeric bounding-box + AIS 91°/181° & null-island sentinel check before string/object allocation. */
export function inSeaBounds(lat: number, lon: number, sea: readonly [number, number, number, number] = SEA): boolean {
  return (
    Number.isFinite(lat) && Number.isFinite(lon) &&
    lat >= sea[0] && lat <= sea[2] &&
    lon >= sea[1] && lon <= sea[3] &&
    Math.abs(lat) <= 90 && Math.abs(lon) <= 180 &&
    !(Math.abs(lat) < 1e-4 && Math.abs(lon) < 1e-4)
  );
}

/** Ship-and-cargo type (ITU-R M.1371 + UNECE/CCNR European Inland AIS ERI 8xxx codes) to the renderer's classes. */
export function shipClass(s: Static, nav?: number): { class: string; kindName: string } {
  const t = s.type ?? 0, len = s.length ?? 0, beam = s.beam ?? 0, n = s.name ?? '';
  // European Inland AIS Electronic Reporting International (ERI) 8000-series vessel codes
  if (t >= 8000 && t <= 8999) {
    if ((t >= 8020 && t <= 8029) || t === 8040 || (t >= 8160 && t <= 8169)) return { class: 'tanker', kindName: 'Inland tanker' };
    if (t >= 8210 && t <= 8399) return { class: 'cargo', kindName: 'Pushed barge convoy' };
    if (t >= 8410 && t <= 8439) return { class: 'tug', kindName: 'Pusher tug' };
    if (t >= 8440 && t <= 8449) return len >= 80 || RIVER_CRUISE.test(n) ? { class: 'cruise', kindName: 'River cruise ship' } : { class: 'passenger', kindName: 'Passenger vessel' };
    if (t >= 8450 && t <= 8469) return { class: 'other', kindName: 'Service vessel' };
    return { class: 'cargo', kindName: 'Inland cargo vessel' };
  }
  if (t === 30) return { class: 'fishing', kindName: 'Fishing vessel' };
  if (t === 31 || t === 32) return { class: 'tug', kindName: nav === 12 ? 'Pusher tug' : 'Towing vessel' };
  if (t === 33) return { class: 'other', kindName: 'Dredger' };
  if (t === 34) return { class: 'other', kindName: 'Dive vessel' };
  if (t === 35) return { class: 'other', kindName: 'Military vessel' };
  if (t === 36) return { class: 'sailing', kindName: 'Sailing vessel' };
  if (t === 37) return { class: 'pleasure', kindName: 'Pleasure craft' };
  if (t >= 40 && t <= 49) return { class: 'ferry', kindName: len > 0 && len <= 45 ? 'High-speed passenger craft' : 'High-speed craft' };
  if (t === 50) return { class: 'pilot', kindName: 'Pilot boat' };
  if (t === 51) return { class: 'other', kindName: 'Search and rescue vessel' };
  if (t === 52) return { class: 'tug', kindName: nav === 12 ? 'Pusher tug' : 'Tug' };
  if (t === 55) return { class: 'other', kindName: 'Law enforcement vessel' };
  if (t === 58) return { class: 'other', kindName: 'Medical transport' };
  if (t >= 60 && t <= 69) {
    if (len >= 150) return { class: 'cruise', kindName: 'Cruise ship' };
    if ((len >= 80 && (beam === 0 || beam <= 24)) || RIVER_CRUISE.test(n)) return { class: 'cruise', kindName: 'River cruise ship' };
    return { class: 'passenger', kindName: 'Passenger vessel' };
  }
  if (t >= 70 && t <= 79) {
    if (len >= 130 && BOXES.test(n)) return { class: 'container', kindName: 'Container ship' };
    if (nav === 12) return { class: 'cargo', kindName: 'Pushed barge convoy' };
    return { class: 'cargo', kindName: 'Cargo ship' };
  }
  if (t >= 80 && t <= 89) return { class: 'tanker', kindName: 'Tanker' };
  return { class: /^(R\/?V|RV) /i.test(n) ? 'research' : 'other', kindName: t >= 90 ? 'Vessel' : 'Vessel (type not reported)' };
}

/** Position + static → entity. Small private boats are shown, but neither named nor numbered. */
export class Fleet {
  private salt: string;
  readonly statics: Map<string, Static>;
  private ids = new Map<string, string>();
  private dirty = false;
  private saved = Date.now();
  constructor(private source: string, private ctx: AdapterContext) {
    this.salt = ctx.cacheGet<string>('salt') ?? randomBytes(12).toString('hex');
    ctx.cacheSet('salt', this.salt);
    this.statics = new Map(ctx.cacheGet<[string, Static][]>('static') ?? []);
  }
  bind(ctx: AdapterContext): this {
    this.ctx = ctx;
    return this;
  }
  private idOf(mmsi: string): string {
    const hit = this.ids.get(mmsi);
    if (hit !== undefined) return hit;
    const id = `${this.source}:${createHash('sha1').update(this.salt + mmsi).digest('hex').slice(0, 12)}`;
    this.ids.set(mmsi, id);
    if (this.ids.size > MAX_ID_CACHE) this.ids.delete(this.ids.keys().next().value!);
    return id;
  }
  learn(mmsi: string, s: Static, now = Date.now()) {
    const old = this.statics.get(mmsi);
    let changed = !old;
    const next: Static = old ? { ...old, t: now } : { t: now };
    if (s.name && s.name !== next.name) { next.name = s.name; changed = true; }
    if (s.type && s.type !== next.type) { next.type = s.type; changed = true; }
    if (s.length && s.length !== next.length) { next.length = s.length; changed = true; }
    if (s.beam && s.beam !== next.beam) { next.beam = s.beam; changed = true; }
    if (s.dest && s.dest !== next.dest) { next.dest = s.dest; changed = true; }
    if (s.call && s.call !== next.call) { next.call = s.call; changed = true; }
    if (s.imo && s.imo !== next.imo) { next.imo = s.imo; changed = true; }
    if (s.draught && s.draught !== next.draught) { next.draught = s.draught; changed = true; }
    this.statics.delete(mmsi);
    this.statics.set(mmsi, next);
    if (changed) this.dirty = true;
    if (this.statics.size > 3000) this.statics.delete(this.statics.keys().next().value!);
  }
  save(force = false) {
    if (!this.dirty || (!force && Date.now() - this.saved < 120e3)) return;
    this.ctx.cacheSet('static', [...this.statics], 30 * 864e5); this.dirty = false; this.saved = Date.now();
  }
  entity(f: Fix, sea: readonly [number, number, number, number] = SEA): Entity | undefined {
    if (!isValidShipMmsi(f.mmsi)) return; // ships only: no shore stations, aids, SAR aircraft or beacons
    if (!inSeaBounds(f.lat, f.lon, sea)) return;
    const st = this.statics.get(f.mmsi) ?? {}, c = shipClass(st, f.nav);
    const priv = (c.class === 'pleasure' || c.class === 'sailing' || !st.type) && !((st.length ?? 0) >= 24);
    const knots = f.sog != null && Number.isFinite(f.sog) && f.sog >= 0 && f.sog < 102.2 ? f.sog : undefined;
    const still = f.nav === 1 || f.nav === 5 || (knots ?? 0) < 0.3;
    const hdg = f.hdg != null && Number.isFinite(f.hdg) && f.hdg >= 0 && f.hdg < 360
      ? f.hdg
      : f.cog != null && Number.isFinite(f.cog) && f.cog >= 0 && f.cog < 360 && (knots ?? 0) > 0.5 ? f.cog : undefined;
    const flag = priv ? undefined : mmsiCountry(f.mmsi);
    return {
      id: this.idOf(f.mmsi),
      kind: 'vessel', source: this.source, basis: 'observed', label: priv || !st.name ? c.kindName : nice(st.name),
      lat: f.lat, lon: f.lon, heading: hdg, speed: knots == null ? undefined : knots * MPS_PER_KNOT, t: f.t,
      expires: f.t + (still ? 60 : 12) * 60e3,
      props: {
        class: c.class, type: c.kindName, status: f.nav != null ? NAV[f.nav] : undefined, length: st.length, beam: st.beam,
        ...(priv ? {} : { mmsi: f.mmsi, imo: st.imo, call: st.call, dest: st.dest ? nice(st.dest) : undefined, draft: st.draught, ...(flag ? { flag } : {}) }),
      },
    };
  }
}

const fleets = new Map<string, Fleet>();
export function getFleet(source: string, ctx: AdapterContext): Fleet {
  const existing = fleets.get(source);
  if (existing) return existing.bind(ctx);
  const created = new Fleet(source, ctx);
  fleets.set(source, created);
  return created;
}
export function resetFleetsForTest(): void {
  fleets.clear();
  seen.clear();
}

/** AIS text is upper case, @-padded and free-form. */
export const clean = (s: unknown): string | undefined => {
  if (s == null) return undefined;
  const raw = typeof s === 'string' ? s : String(s);
  const at = raw.indexOf('@');
  const cut = at >= 0 ? raw.slice(0, at) : raw;
  const trimmed = cut.replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim();
  return trimmed || undefined;
};
export const nice = (s: string) => s.toLowerCase().replace(/(^|[\s.(/>-])([a-z])/g, (_, a, b) => a + b.toUpperCase()).replace(/\b(Msc|Cma|Cgm|Usns|Uscgc|Rv|Ii|Iii|Iv|Us|Ms|Mv|Ss|Hsc|Kfgs|Tms|Gms|Mgs|Sb)\b/g, (x) => x.toUpperCase());

/** Boats a transit feed already draws (ferries that report their own position, route and destination), by name.
 *  An AIS feed skips them, so a ferry is one boat on the water and not two. */
export const transitBoats = new Map<string, number>();
export const boatKey = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
export const isTransitBoat = (name: unknown, now = Date.now()) => { const k = boatKey(name), t = k ? transitBoats.get(k) : undefined; return t != null && now - t < 15 * 60e3; };

/** Which vessels each feed saw last, so two feeds never draw the same ship twice. */
export const seen = new Map<string, { source: string; t: number }>();
export function claim(mmsi: string, source: string, t: number): boolean {
  const o = seen.get(mmsi);
  if (o && o.source !== source && t < o.t + 180e3) return false;
  if (o) seen.delete(mmsi);
  seen.set(mmsi, { source, t });
  if (seen.size > 5000) seen.delete(seen.keys().next().value!);
  return true;
}

const finiteNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/**
 * Fast Open Waters GeoJSON parser:
 * - Pre-filters numeric [lon, lat] against `sea` bbox before MMSI padding, date parsing or static string cleaning
 * - Rejects stale positions (> `maxAgeMs`) and AIS 91/181 sentinels
 * - Coalesces duplicate MMSI features within one snapshot so the newest timestamp wins
 */
export function parseOpenWatersFeatures(
  features: readonly any[],
  fleet: Fleet,
  now = Date.now(),
  sea: readonly [number, number, number, number] = SEA,
  maxAgeMs = MAX_AIS_AGE_MS,
): Entity[] {
  const bestFixes = new Map<string, Fix>();
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    const p = f?.properties, c = f?.geometry?.coordinates;
    if (!p || !Array.isArray(c) || c.length < 2 || (p.kind && p.kind !== 'vessel')) continue;
    const lat = +c[1], lon = +c[0];
    if (!inSeaBounds(lat, lon, sea)) continue;
    const mmsi = normalizeMmsi(p.mmsi ?? f.id);
    if (!mmsi) continue;
    const rawT = ts(p.seen);
    if (!rawT) continue;
    const t = Math.min(rawT, now);
    if (now - t > maxAgeMs) continue;

    const name = clean(p.name);
    fleet.learn(mmsi, {
      name,
      type: finiteNum(p.type),
      length: finiteNum(p.length),
      beam: finiteNum(p.beam),
      dest: clean(p.destination),
      call: clean(p.callsign),
      imo: finiteNum(p.imo),
      draught: finiteNum(p.draught),
    }, now);
    if (isTransitBoat(name ?? fleet.statics.get(mmsi)?.name, now)) continue;

    const prev = bestFixes.get(mmsi);
    if (!prev || t >= prev.t) {
      bestFixes.set(mmsi, {
        mmsi,
        lat,
        lon,
        sog: finiteNum(p.sog),
        cog: finiteNum(p.cog),
        hdg: finiteNum(p.heading),
        nav: finiteNum(p.nav_status),
        t,
      });
    }
  }

  const list: Entity[] = [];
  for (const [mmsi, fix] of bestFixes) {
    const e = fleet.entity(fix, sea);
    if (e && claim(mmsi, 'openwaters', fix.t)) list.push(e);
  }
  return list;
}
