import type { IncomingMessage } from 'node:http';

/** Token buckets per visitor and class of request. O(1) Map-order LRU eviction; nothing about visitors is stored or logged. */
export class RateLimiter {
  private m = new Map<string, { n: number; t: number; orderT: number }>();
  private lastOrderT = -Infinity;
  private monotonic = true;

  constructor(private max = 20000) {}

  /** true when allowed; `rate` tokens per second up to `burst` */
  take(key: string, rate: number, burst: number, now = Date.now(), cost = 1): boolean {
    const b = this.m.get(key);
    if (b !== undefined) {
      const dt = now - b.t;
      if (dt > 0) {
        b.n = Math.min(burst, b.n + dt * 0.001 * rate);
        b.t = now;
        // Amortize Map delete+reinsert promotion to at most once per second per active visitor key.
        if (now - b.orderT >= 1000) {
          if (now < this.lastOrderT) this.monotonic = false;
          else this.lastOrderT = now;
          b.orderT = now;
          this.m.delete(key);
          this.m.set(key, b);
        }
      } else if (dt < 0) {
        this.monotonic = false;
      }
      if (b.n < cost) return false;
      b.n -= cost;
      return true;
    }
    if (this.m.size >= this.max) {
      // O(1) eviction: front of Map is oldest-promoted bucket (stale >120s if any exist, otherwise LRU).
      const oldestKey = this.m.keys().next().value;
      if (oldestKey !== undefined) this.m.delete(oldestKey);
    }
    if (now < this.lastOrderT) this.monotonic = false;
    else this.lastOrderT = now;
    if (burst < cost) {
      this.m.set(key, { n: burst, t: now, orderT: now });
      return false;
    }
    this.m.set(key, { n: burst - cost, t: now, orderT: now });
    return true;
  }

  prune(now = Date.now()) {
    const cutoff = now - 120e3;
    if (this.monotonic) {
      // `orderT` is non-decreasing and `b.t` is within [b.orderT, b.orderT + 1000), so once `b.orderT >= cutoff` every remaining bucket is fresh.
      for (const [k, b] of this.m) {
        if (b.orderT >= cutoff) break;
        if (b.t < cutoff) this.m.delete(k);
      }
    } else {
      for (const [k, b] of this.m) if (b.t < cutoff) this.m.delete(k);
    }
    while (this.m.size > this.max) {
      const oldestKey = this.m.keys().next().value;
      if (oldestKey === undefined) break;
      this.m.delete(oldestKey);
    }
  }

  get size() { return this.m.size; }
}

const IPV6_MEMO_MAX = 1024;
const ipv6Memo = new Map<string, string>();

function normalizeIpv6Prefix64(ip: string): string {
  const hit = ipv6Memo.get(ip);
  if (hit !== undefined) {
    // Only pay Map promotion cost when cache exceeds half capacity.
    if (ipv6Memo.size > (IPV6_MEMO_MAX >> 1)) { ipv6Memo.delete(ip); ipv6Memo.set(ip, hit); }
    return hit;
  }
  let out: string;
  const dbl = ip.indexOf('::');
  if (dbl < 0) {
    let pos = 0, cut = -1;
    for (let g = 0; g < 4; g++) {
      const c = ip.indexOf(':', pos);
      if (c < 0) { cut = -1; break; }
      cut = c;
      pos = c + 1;
    }
    out = cut < 0 ? ip : ip.slice(0, cut);
  } else {
    let hLen = 0;
    if (dbl > 0) {
      hLen = 1;
      let p = 0;
      while (true) {
        const c = ip.indexOf(':', p);
        if (c < 0 || c >= dbl) break;
        if (hLen === 4) { out = ip.slice(0, c); hLen = -1; break; }
        hLen++;
        p = c + 1;
      }
    }
    if (hLen === -1) {
      out = out!;
    } else if (hLen >= 4) {
      out = ip.slice(0, dbl);
    } else {
      const bStart = dbl + 2;
      const secondDbl = ip.indexOf('::', bStart);
      const bEnd = secondDbl >= 0 ? secondDbl : ip.length;
      let tLen = 0;
      if (bStart < bEnd) {
        tLen = 1;
        let p = bStart;
        while (true) {
          const c = ip.indexOf(':', p);
          if (c < 0 || c >= bEnd) break;
          tLen++;
          p = c + 1;
        }
      }
      const zeros = Math.max(0, 8 - hLen - tLen);
      out = dbl > 0 ? ip.slice(0, dbl) : '';
      let taken = hLen;
      const takeZ = Math.min(4 - taken, zeros);
      for (let i = 0; i < takeZ; i++) out = out ? out + ':0' : '0';
      taken += takeZ;
      if (taken < 4 && tLen > 0) {
        const needT = Math.min(4 - taken, tLen);
        let p = bStart, tCut = bEnd;
        for (let i = 0; i < needT; i++) {
          const c = ip.indexOf(':', p);
          if (c < 0 || c >= bEnd) { tCut = bEnd; break; }
          tCut = c;
          p = c + 1;
        }
        const tailSlice = ip.slice(bStart, tCut);
        out = out ? out + ':' + tailSlice : tailSlice;
      }
    }
  }
  if (ipv6Memo.size >= IPV6_MEMO_MAX) {
    const oldest = ipv6Memo.keys().next().value;
    if (oldest !== undefined) ipv6Memo.delete(oldest);
  }
  ipv6Memo.set(ip, out);
  return out;
}

/** Visitor identity for limiting. Proxy headers are believed only when TRUST_PROXY says a proxy is in front.
 *  IPv6 is grouped by /64, the smallest block a single subscriber normally controls. */
export function clientKey(req: IncomingMessage, trust: string): string {
  let ip = '';
  if (trust === 'cloudflare') {
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string') ip = cf;
    else if (Array.isArray(cf) && cf.length) ip = cf[0];
  } else if (trust === 'proxy') {
    const xff = req.headers['x-forwarded-for'];
    const raw = typeof xff === 'string' ? xff : Array.isArray(xff) && xff.length ? xff[xff.length - 1] : '';
    if (raw) {
      const comma = raw.lastIndexOf(',');
      ip = (comma >= 0 ? raw.slice(comma + 1) : raw).trim();
    }
  }
  if (!ip || ip.length > 45) ip = req.socket?.remoteAddress ?? '?';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip.indexOf(':') >= 0) ip = normalizeIpv6Prefix64(ip);
  return ip;
}

/** Runs at most `n` jobs at once with a short O(1) cursor queue; beyond that, callers are told to come back. */
export class Gate {
  private active = 0;
  private q: ((() => void) | undefined)[] = [];
  private head = 0;

  constructor(private n: number, private maxQueue: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.n) {
      if (this.q.length - this.head >= this.maxQueue) throw new Busy();
      await new Promise<void>((r) => this.q.push(r));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      if (this.head < this.q.length) {
        const next = this.q[this.head]!;
        this.q[this.head++] = undefined;
        if (this.head === this.q.length) {
          this.q.length = 0;
          this.head = 0;
        } else if (this.head >= 64 && this.head * 2 >= this.q.length) {
          this.q.splice(0, this.head);
          this.head = 0;
        }
        next();
      }
    }
  }
}
export class Busy extends Error { constructor() { super('busy'); } }

/** Size-bounded LRU of response bodies. */
export class BodyCache {
  private m = new Map<string, Buffer>();
  bytes = 0;

  constructor(private max: number) {}

  get(k: string) {
    const b = this.m.get(k);
    if (b !== undefined && this.m.size > 1) {
      this.m.delete(k);
      this.m.set(k, b);
    }
    return b;
  }

  set(k: string, b: Buffer) {
    const o = this.m.get(k);
    if (o !== undefined) {
      this.bytes -= o.length;
      this.m.delete(k);
    }
    if (b.length > this.max * 0.5) return;
    this.m.set(k, b);
    this.bytes += b.length;
    if (this.bytes > this.max) {
      for (const [x, v] of this.m) {
        this.m.delete(x);
        this.bytes -= v.length;
        if (this.bytes <= this.max) break;
      }
    }
  }
}
