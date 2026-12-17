import type { CityEvent, Entity, EnvReading, Basis } from '../../../shared/model.ts';
import { CITY } from '../../../shared/city.ts';

export interface FetchOpts {
  headers?: Record<string, string>;
  method?: string;
  body?: string;
  /** default 20000 */
  timeoutMs?: number;
  /** default 30 MB */
  maxBytes?: number;
}

export interface AdapterContext {
  /** Fetchers add a generic UA, timeouts, size caps, gzip and conditional requests.
   *  On HTTP 304 they transparently return the previous parsed body. Non-2xx throws HttpError
   *  (429/503 Retry-After is honoured by the scheduler). */
  json<T = any>(url: string, opts?: FetchOpts): Promise<T>;
  text(url: string, opts?: FetchOpts): Promise<string>;
  buffer(url: string, opts?: FetchOpts): Promise<Buffer>;

  /** Replace this adapter's entities (within `scope`, default '') with exactly this list. */
  setEntities(list: Entity[], scope?: string): void;
  /** Add or update without removing others. Pair with `expires`. For streams. */
  upsertEntities(list: Entity[]): void;
  /** Replace this adapter's events (within `scope`) with exactly this list. */
  setEvents(list: CityEvent[], scope?: string): void;
  upsertEvents(list: CityEvent[]): void;
  /** City-wide value that shapes the world, e.g. env('weather', {...}) */
  env(key: string, value: unknown, t?: number, basis?: Basis): void;
  getEnv(key: string): EnvReading | undefined;

  /** Small persistent per-adapter KV (SQLite), e.g. geocode or route caches. */
  cacheGet<T = any>(key: string): T | undefined;
  cacheSet(key: string, value: unknown, ttlMs?: number): void;

  /** Server-side secret from the environment. Only names listed in `requires`/`optional`. */
  secret(name: string): string | undefined;
  /** Call when a stream receives data so health stays fresh. */
  alive(): void;
  log(msg: string): void;
  signal: AbortSignal;
}

export interface Adapter {
  /** Must equal the id of a record in a registry file: registry/*.json here, or the city's own */
  id: string;
  /** poll period; streams use it as the staleness yardstick */
  intervalMs: number;
  /** env vars without which the adapter stays dormant */
  requires?: string[];
  optional?: string[];
  /** Periodic pull. Throw on failure; the scheduler backs off exponentially. */
  poll?(ctx: AdapterContext): Promise<void>;
  /** Long-lived connection. Resolve/throw when it ends; the scheduler reconnects with backoff. */
  stream?(ctx: AdapterContext): Promise<void>;
  /** considered stale after this long without success; default 4 × intervalMs */
  staleAfterMs?: number;
  /** A large or slow fetch. On a cold start it waits for the back of the start-up window, so the light feeds fill the map first. */
  heavy?: boolean;
}

/** Use in each adapter file: `export default defineAdapter({...})` (an array is fine too). */
export const defineAdapter = <T extends Adapter | Adapter[]>(a: T): T => a;

export class HttpError extends Error {
  constructor(public status: number, public url: string, public retryAfterMs?: number, body = '') {
    super(`HTTP ${status} ${new URL(url).host}${body ? ': ' + body.slice(0, 160) : ''}`);
  }
}

// ---- helpers adapters share --------------------------------------------------------------

export const MPS_PER_KNOT = 0.514444;
export const FT = 0.3048;

/** Parse many timestamp shapes to epoch ms; NaN-safe (returns undefined). */
export function ts(v: unknown): number | undefined {
  if (v == null || v === '') return undefined;
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
  const n = Date.parse(String(v));
  return Number.isFinite(n) ? n : undefined;
}

/** Epoch ms for a wall-clock time in the city's own zone ("2026-11-30 19:05" / "2026-11-30T19:05:00"). */
export function localTime(s: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(s.trim());
  if (!m) return undefined;
  const utc = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
  let guess = utc;
  for (let i = 0; i < 2; i++) guess = utc - localOffsetMs(guess);
  return guess;
}
const fmt = new Intl.DateTimeFormat('en-US', {
  timeZone: CITY.tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const HOUR_MS = 3600_000;
const MAX_TZ_HOURS = 512;
const hourOffsetCache = new Map<number, number>();

function rawLocalOffsetMs(t: number): number {
  let yr = 0, mo = 0, dy = 0, hr = 0, mn = 0, sc = 0;
  for (const { type, value } of fmt.formatToParts(new Date(t))) {
    if (type === 'year') yr = +value;
    else if (type === 'month') mo = +value;
    else if (type === 'day') dy = +value;
    else if (type === 'hour') hr = +value;
    else if (type === 'minute') mn = +value;
    else if (type === 'second') sc = +value;
  }
  return Date.UTC(yr, mo - 1, dy, hr, mn, sc) - Math.floor(t / 1000) * 1000;
}

function hourBoundaryOffset(h: number): number {
  let v = hourOffsetCache.get(h);
  if (v !== undefined) return v;
  v = rawLocalOffsetMs(h * HOUR_MS);
  if (hourOffsetCache.size >= MAX_TZ_HOURS) {
    const oldest = hourOffsetCache.keys().next().value;
    if (oldest !== undefined) hourOffsetCache.delete(oldest);
  }
  hourOffsetCache.set(h, v);
  return v;
}

export function localOffsetMs(t: number): number {
  if (!Number.isFinite(t)) return NaN;
  const h = Math.floor(t / HOUR_MS);
  const o0 = hourBoundaryOffset(h);
  if (t === h * HOUR_MS) return o0;
  const o1 = hourBoundaryOffset(h + 1);
  // Exact across DST: if both UTC hour boundaries share the same offset, no transition occurred inside this hour.
  return o0 === o1 ? o0 : rawLocalOffsetMs(t);
}
/** YYYY-MM-DD in the city. */
export function localDate(t = Date.now()): string {
  return new Date(t + localOffsetMs(t)).toISOString().slice(0, 10);
}

/** Strip tags/entities and collapse whitespace. */
export function plain(html: unknown, max = 400): string {
  const s = String(html ?? '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;|&rsquo;|&#8217;/g, '’').replace(/&ndash;|&#8211;/g, '–').replace(/&mdash;|&#8212;/g, '—')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(+n, 0x10ffff))).replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;
}

/** Remove things that look like personal data from free text written by the public. */
export function redact(s: string): string {
  return s
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
    .replace(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g, '[phone]')
    .replace(/\b(?:MA\s+)?(?:licen[cs]e\s+plate|plate|registration|reg\.?)\s*(?:#|no\.?|number|:)\s*:?\s*[A-Z0-9]{4,8}\b/gi, '[plate]');
}

/** Minimal RFC-4180 CSV → objects (slice-accelerated scanner + direct object construction). */
export function csv(text: string): Record<string, string>[] {
  const len = text.length;
  if (!len) return [];
  const out: Record<string, string>[] = [];
  let head: string[] | null = null;
  const row: string[] = [];
  let f = '', q = false, i = 0;

  const commitRow = () => {
    if (!head) {
      head = new Array<string>(row.length);
      for (let j = 0; j < row.length; j++) {
        const h = row[j].trim();
        head[j] = j === 0 && h.charCodeAt(0) === 0xfeff ? h.slice(1) : h;
      }
    } else if (row.length > 1 || row[0]) {
      const obj: Record<string, string> = {};
      for (let j = 0; j < head.length; j++) obj[head[j]] = row[j] ?? '';
      out.push(obj);
    }
    row.length = 0;
  };

  while (i < len) {
    if (q) {
      const nextQ = text.indexOf('"', i);
      if (nextQ < 0) {
        f = f ? f + text.slice(i) : text.slice(i);
        i = len;
        break;
      }
      if (nextQ + 1 < len && text.charCodeAt(nextQ + 1) === 34) {
        f += text.slice(i, nextQ + 1);
        i = nextQ + 2;
      } else {
        f = f ? f + text.slice(i, nextQ) : text.slice(i, nextQ);
        i = nextQ + 1;
        q = false;
      }
    } else {
      const ch = text.charCodeAt(i);
      if (ch === 34) {
        q = true;
        i++;
      } else if (ch === 44) {
        row.push(f);
        f = '';
        i++;
      } else if (ch === 10) {
        row.push(f.endsWith('\r') ? f.slice(0, -1) : f);
        f = '';
        commitRow();
        i++;
      } else {
        const start = i;
        i++;
        while (i < len) {
          const c = text.charCodeAt(i);
          if (c === 44 || c === 10 || c === 34) break;
          i++;
        }
        const chunk = text.slice(start, i);
        f = f ? f + chunk : chunk;
      }
    }
  }
  if (f || row.length) {
    row.push(f);
    commitRow();
  }
  return out;
}

const MAX_XML_CACHE = 128;
const xmlAllCache = new Map<string, RegExp>();
const xmlFirstCache = new Map<string, RegExp>();
const XML_ATTR_RE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function getXmlAllRe(tag: string): RegExp {
  let re = xmlAllCache.get(tag);
  if (!re) {
    if (xmlAllCache.size >= MAX_XML_CACHE) xmlAllCache.delete(xmlAllCache.keys().next().value!);
    re = new RegExp(`<${tag}(\\s[^>]*?)?(?:/>|>([\\s\\S]*?)</${tag}>)`, 'g');
    xmlAllCache.set(tag, re);
  }
  re.lastIndex = 0;
  return re;
}

function getXmlFirstRe(tag: string): RegExp {
  let re = xmlFirstCache.get(tag);
  if (!re) {
    if (xmlFirstCache.size >= MAX_XML_CACHE) xmlFirstCache.delete(xmlFirstCache.keys().next().value!);
    re = new RegExp(`<${tag}(?:\\s[^>]*?)?(?:/>|>([\\s\\S]*?)</${tag}>)`);
    xmlFirstCache.set(tag, re);
  }
  return re;
}

/** Tiny tolerant XML helpers for feeds: every <tag ...>inner</tag> at any depth. */
export function xmlAll(xml: string, tag: string): { attrs: Record<string, string>; inner: string }[] {
  const re = getXmlAllRe(tag);
  const out: { attrs: Record<string, string>; inner: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const attrs: Record<string, string> = {};
    const rawAttrs = m[1];
    if (rawAttrs) {
      XML_ATTR_RE.lastIndex = 0;
      let am: RegExpExecArray | null;
      while ((am = XML_ATTR_RE.exec(rawAttrs))) attrs[am[1]] = am[2] ?? am[3] ?? '';
    }
    out.push({ attrs, inner: m[2] ?? '' });
  }
  return out;
}
export function xmlText(xml: string, tag: string): string {
  const m = getXmlFirstRe(tag).exec(xml);
  if (!m || !m[1]) return '';
  const inner = m[1];
  return (inner.includes('<![CDATA[') ? inner.replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1') : inner).trim();
}

/** Minimal iCalendar → events (no RRULE expansion). */
export function ical(text: string): { summary: string; description: string; location: string; url: string; uid: string; start?: number; end?: number }[] {
  const lines = text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const out: any[] = []; let cur: any = null;
  const un = (s: string) => s.replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1');
  const time = (_key: string, v: string) => {
    const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?/.exec(v); if (!m) return undefined;
    if (m[7]) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    return localTime(`${m[1]}-${m[2]}-${m[3]} ${m[4] ?? '00'}:${m[5] ?? '00'}:${m[6] ?? '00'}`);
  };
  for (const l of lines) {
    if (l === 'BEGIN:VEVENT') { cur = { summary: '', description: '', location: '', url: '', uid: '' }; continue; }
    if (l === 'END:VEVENT') { if (cur) out.push(cur); cur = null; continue; }
    if (!cur) continue;
    const i = l.indexOf(':'); if (i < 0) continue;
    const key = l.slice(0, i), v = l.slice(i + 1), Semi = key.indexOf(';'), k = Semi < 0 ? key : key.slice(0, Semi);
    if (k === 'SUMMARY') cur.summary = un(v); else if (k === 'DESCRIPTION') cur.description = un(v);
    else if (k === 'LOCATION') cur.location = un(v); else if (k === 'URL') cur.url = v; else if (k === 'UID') cur.uid = v;
    else if (k === 'DTSTART') cur.start = time(key, v); else if (k === 'DTEND') cur.end = time(key, v);
  }
  return out;
}

const DEG_RAD = Math.PI / 180;
const EARTH_R = 6371008.8;
export function distM(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const x = (bLon - aLon) * DEG_RAD * Math.cos((aLat + bLat) * 0.5 * DEG_RAD);
  const y = (bLat - aLat) * DEG_RAD;
  return Math.sqrt(x * x + y * y) * EARTH_R;
}
export function bearing(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const y = Math.sin((bLon - aLon) * DEG_RAD) * Math.cos(bLat * DEG_RAD);
  const x = Math.cos(aLat * DEG_RAD) * Math.sin(bLat * DEG_RAD) - Math.sin(aLat * DEG_RAD) * Math.cos(bLat * DEG_RAD) * Math.cos((bLon - aLon) * DEG_RAD);
  return (Math.atan2(y, x) / DEG_RAD + 360) % 360;
}
