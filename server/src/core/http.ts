import { HttpError, type FetchOpts } from './adapter.ts';

/** Deliberately generic: no project, operator or contact. Operators may set their own identity with USER_AGENT. */
export const userAgent = () => process.env.USER_AGENT || 'open-data-client/1.0';

const EMPTY_BUF = Buffer.alloc(0);
const MAX_SINGLE_CACHE_BYTES = 4_000_000;
const MAX_MEMO_TEXT_BYTES = 512_000;

interface Cached {
  etag?: string;
  modified?: string;
  body: Buffer;
  text?: string;
  bytes: number;
  /** epoch ms; skip the network until then */
  freshUntil?: number;
}

function parseFreshUntil(cc: string): { storable: boolean; freshUntil?: number } {
  if (!cc) return { storable: true };
  const storable = !/(?:^|,)\s*(?:no-store|no-cache|private)\b/i.test(cc);
  if (!storable) return { storable: false };
  const maxAge = /(?:^|,)\s*max-age=(\d+)/i.exec(cc);
  const freshUntil = maxAge && +maxAge[1] > 0 ? Date.now() + +maxAge[1] * 1000 : undefined;
  return { storable: true, freshUntil };
}

/** Conditional-request aware fetcher, one per adapter. Entry- and byte-bounded LRU; honors Cache-Control max-age and backs off on 429/503. */
export class Http {
  private cache = new Map<string, Cached>();
  private _cacheBytes = 0;
  lastLatency = 0;

  constructor(
    private signal: AbortSignal,
    private maxEntries = 32,
    private maxCacheBytes = 8_000_000,
  ) {}

  get cacheSize() { return this.cache.size; }
  get cacheBytes() { return this._cacheBytes; }

  private touch(key: string, entry: Cached) {
    this.cache.delete(key);
    this.cache.set(key, entry);
  }

  private evictIfNeeded() {
    while (this.cache.size > this.maxEntries || this._cacheBytes > this.maxCacheBytes) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      const old = this.cache.get(oldestKey)!;
      this._cacheBytes -= old.bytes;
      this.cache.delete(oldestKey);
    }
  }

  private storeCache(key: string, entry: Cached) {
    const prev = this.cache.get(key);
    if (prev) {
      this._cacheBytes -= prev.bytes;
      this.cache.delete(key);
    }
    if (entry.bytes > this.maxCacheBytes || this.maxEntries <= 0) return;
    this.cache.set(key, entry);
    this._cacheBytes += entry.bytes;
    this.evictIfNeeded();
  }

  private async fetchInternal(url: string, o: FetchOpts = {}, attempt = 0): Promise<{ body: Buffer; cached?: Cached }> {
    const t0 = performance.now();
    const key = o.body ? url + '\n' + o.body : url;
    const hit = this.cache.get(key);
    // A fresh cached body is the answer. This is what keeps a 429 from being asked again every poll.
    if (hit?.freshUntil && Date.now() < hit.freshUntil && attempt === 0) {
      this.touch(key, hit);
      this.lastLatency = 0;
      return { body: hit.body, cached: hit };
    }
    const headers: Record<string, string> = { 'user-agent': userAgent(), accept: '*/*', ...o.headers };
    if (hit?.etag) headers['if-none-match'] = hit.etag;
    if (hit?.modified) headers['if-modified-since'] = hit.modified;
    const res = await fetch(url, {
      method: o.method ?? (o.body ? 'POST' : 'GET'),
      body: o.body,
      headers,
      redirect: 'follow',
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(o.timeoutMs ?? 20000)]),
    });
    if (res.status === 304 && hit) {
      this.lastLatency = performance.now() - t0;
      const etag = res.headers.get('etag');
      if (etag) hit.etag = etag;
      const { storable, freshUntil } = parseFreshUntil(res.headers.get('cache-control') ?? '');
      if (storable && freshUntil) hit.freshUntil = freshUntil;
      this.touch(key, hit);
      await res.body?.cancel();
      return { body: hit.body, cached: hit };
    }
    if (!res.ok) {
      const ra = res.headers.get('retry-after');
      const ms = ra ? (/^\d+$/.test(ra) ? +ra * 1000 : Date.parse(ra) - Date.now()) : undefined;
      const retryable = res.status === 429 || res.status === 503;
      if (retryable && attempt < 3 && !this.signal.aborted) {
        await res.body?.cancel().catch(() => {});
        const wait = Math.min(Math.max(ms && ms > 0 ? ms : 250 * 2 ** attempt, 200), 8000);
        await new Promise<void>((resolve, reject) => {
          const stop = () => {
            clearTimeout(t);
            reject(this.signal.reason ?? new Error('aborted'));
          };
          const t = setTimeout(() => {
            this.signal.removeEventListener('abort', stop);
            resolve();
          }, wait);
          if (this.signal.aborted) stop();
          else this.signal.addEventListener('abort', stop, { once: true });
        });
        return this.fetchInternal(url, o, attempt + 1);
      }
      const detail = await res.text().catch(() => '');
      // A rate limit or an outage with a previous body: keep the city on the last good reading, and do not ask again until the pause is over.
      if (hit && (retryable || res.status >= 500)) {
        this.lastLatency = performance.now() - t0;
        const pause = Math.min(Math.max(ms && ms > 0 ? ms : 15 * 60e3, 15e3), 30 * 60e3);
        hit.freshUntil = Math.max(hit.freshUntil ?? 0, Date.now() + pause);
        this.touch(key, hit);
        return { body: hit.body, cached: hit };
      }
      throw new HttpError(res.status, url, ms && ms > 0 ? ms : undefined, detail);
    }
    const max = o.maxBytes ?? 30e6;
    const cl = res.headers.get('content-length');
    if (cl && +cl > max) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`response over ${max} bytes from ${new URL(url).host}`);
    }
    const chunks: Uint8Array[] = [];
    let n = 0;
    // 204 and 205 carry no body at all; that is an empty answer, not a failure
    if (res.body) {
      for await (const c of res.body as any) {
        n += c.length;
        if (n > max) throw new Error(`response over ${max} bytes from ${new URL(url).host}`);
        chunks.push(c);
      }
    }
    const body = chunks.length === 0
      ? EMPTY_BUF
      : chunks.length === 1
        ? (Buffer.isBuffer(chunks[0]) ? chunks[0] : Buffer.from(chunks[0].buffer, chunks[0].byteOffset, chunks[0].byteLength))
        : Buffer.concat(chunks, n);
    this.lastLatency = performance.now() - t0;
    const etag = res.headers.get('etag') ?? undefined;
    const modified = res.headers.get('last-modified') ?? undefined;
    const { storable, freshUntil } = parseFreshUntil(res.headers.get('cache-control') ?? '');
    let cached: Cached | undefined;
    if ((etag || modified || freshUntil) && body.length < MAX_SINGLE_CACHE_BYTES && storable) {
      cached = { etag, modified, body, bytes: body.length, freshUntil };
      this.storeCache(key, cached);
    }
    return { body, cached };
  }

  async buffer(url: string, o: FetchOpts = {}, attempt = 0): Promise<Buffer> {
    return (await this.fetchInternal(url, o, attempt)).body;
  }

  async text(url: string, o?: FetchOpts): Promise<string> {
    const { body, cached } = await this.fetchInternal(url, o);
    if (cached && body.length <= MAX_MEMO_TEXT_BYTES) {
      if (cached.text !== undefined) return cached.text;
      const decoded = body.toString('utf8');
      cached.text = decoded;
      // Account for memoized UTF-8 string footprint inside the byte-bounded LRU budget.
      const cacheKey = o?.body ? url + '\n' + o.body : url;
      if (this.cache.get(cacheKey) === cached) {
        cached.bytes += decoded.length;
        this._cacheBytes += decoded.length;
        this.evictIfNeeded();
      }
      return decoded;
    }
    return body.toString('utf8');
  }

  async json<T>(url: string, o?: FetchOpts): Promise<T> {
    const s = await this.text(url, o);
    try { return JSON.parse(s); } catch { throw new Error(`not JSON from ${new URL(url).host}: ${s.slice(0, 80).replace(/\s+/g, ' ')}`); }
  }
}
