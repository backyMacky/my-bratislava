import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream, readFileSync, statSync, type Stats } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { brotliCompressSync, constants, gunzipSync, gzip, gzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import type { Entity } from '../../shared/model.ts';
import { Busy, BodyCache, clientKey, Gate, RateLimiter } from './core/guard.ts';
import { installLog } from './core/log.ts';
import { startWatchdog } from './core/watchdog.ts';
import { Streams } from './core/stream.ts';
import { Db } from './core/db.ts';
import { loadEnv } from './core/env.ts';
import { cityHelper, loadAdapters, loadRegistry, loadRules, ROOT, sourcesForPanel, tilesCity, tilesDir } from './core/load.ts';
import type { AdapterContext } from './core/adapter.ts';
import { CITY, historyExcluded } from '../../shared/city.ts';
import { Runner, startupSchedule } from './core/runtime.ts';
import { Store } from './core/store.ts';
import { userAgent } from './core/http.ts';
import { pageOrigin } from './core/public-url.ts';
import { Intelligence } from './intel/engine.ts';

loadEnv(); installLog(); startWatchdog();
const gz = promisify(gzip);
const PORT = +(process.env.PORT ?? 8787), HOST = process.env.HOST ?? '127.0.0.1';
const DATA = join(ROOT, process.env.DATA_DIR ?? 'data');
const FRAME_HOURS = +(process.env.FRAME_HOURS ?? 48), EVENT_DAYS = +(process.env.EVENT_DAYS ?? 30), FRAME_MS = 15000;

const store = new Store();
let db: Db | null = null;
try { db = new Db(join(DATA, 'living.db')); } catch (e) { console.error('history disabled:', e); }
// History belongs to one place. A data folder first filled by another city is refused, not mixed in.
{ const was = db?.kvGet('city'); if (was && was !== CITY.id) { console.error(`${DATA} holds the history of "${was}", and this is "${CITY.id}". Set DATA_DIR to another folder, or remove this one.`); process.exit(1); } if (db && !was) db.kvSet('city', CITY.id); }
const registry = loadRegistry();
const skip = (process.env.DISABLE_ADAPTERS ?? '').split(',').filter(Boolean).map((s) => new RegExp(s.trim()));
const adapters = (await loadAdapters()).filter((a) => !skip.some((r) => r.test(a.id)));
const runners = adapters.map((a) => new Runner(a, store, db));
console.log(`${adapters.length} adapters, ${registry.length} registry records`);
// Moving things first, the rest 220 ms apart (at most 20 s), so start-up is gentle on everyone. Living DC on Fly reaches full
// health this way. If a cold start begins aborting fetches, set STARTUP_SPREAD_MS (e.g. 60000): the first polls are then spread
// across that window, with heavy fetches held to the back of it.
const STARTUP_SPREAD_MS = Math.max(0, +(process.env.STARTUP_SPREAD_MS ?? 0) || 0);
const startPolling = () => { const ordered = runners.slice().sort((a, b) => a.adapter.intervalMs - b.adapter.intervalMs), delays = STARTUP_SPREAD_MS ? startupSchedule(ordered.map((r) => r.adapter), STARTUP_SPREAD_MS) : ordered.map((_, i) => Math.min(i * 220, 20000)); ordered.forEach((r, i) => r.start(delays[i])); };
for (const a of adapters) if (!registry.some((r) => r.id === a.id)) console.warn(`adapter ${a.id} has no registry record`);

const intel = new Intelligence(store, db, await loadRules());
const seen = new Map<string, string>();
const safe = (name: string, fn: () => void) => () => { try { fn(); } catch (e) { console.error(`${name}:`, e); } };
const timers = [
  setInterval(safe('flush', () => store.flush()), 1000),
  setInterval(safe('sweep', () => { store.sweep(); runners.forEach((r) => r.checkStale()); }), 10000),
  setInterval(safe('frame', () => db?.writeFrame(store)), FRAME_MS),
  setInterval(safe('events', () => db?.writeEvents(store, seen)), 60000),
  setInterval(safe('prune', () => db?.prune(FRAME_HOURS, EVENT_DAYS)), 15 * 60e3),
  setInterval(safe('intel', () => intel.tick()), 20000),
];
setTimeout(safe('intel', () => intel.tick()), 15000);

// ---------------------------------------------------------------- protection
const TRUST = process.env.TRUST_PROXY ?? '';
const limiter = new RateLimiter(), heavy = new Gate(2, 12), relay = new Gate(4, 24), blocks = new BodyCache(24e6);
setInterval(() => limiter.prune(), 60000);
const streams = new Streams(store, +(process.env.MAX_CLIENTS ?? 400), +(process.env.MAX_STREAMS_PER_IP ?? 8));
const tally = { req: 0, limited: 0, err: 0 };
/** [tokens per second, burst] per visitor. Sized so an enthusiastic person never notices. */
const LIMITS = { tiles: [60, 2500], page: [5, 60], api: [3, 40], history: [2, 30], lookup: [0.5, 12], stream: [0.2, 12] } as const;
const allow = (k: string, c: keyof typeof LIMITS) => limiter.take(c + k, LIMITS[c][0], LIMITS[c][1]);
const tooMany = (res: ServerResponse, s = 10) => { tally.limited++; res.writeHead(429, { 'retry-after': String(s), 'cache-control': 'no-store', 'content-type': 'application/json' }).end('{"error":"slow down"}'); };
setInterval(() => { const ok = runners.filter((r) => r.health.state === 'ok').length; console.log(`status viewers=${streams.size} peak=${streams.peak} sources=${ok}/${runners.filter((r) => r.health.state !== 'dormant').length} entities=${store.entities.size} events=${store.events.size} req=${tally.req} limited=${tally.limited} err=${tally.err} streamMB=${(streams.sent / 1e6).toFixed(1)} rss=${Math.round(process.memoryUsage().rss / 1e6)}MB`); tally.req = tally.limited = tally.err = 0; streams.sent = 0; streams.peak = streams.size; }, 10 * 60e3);

// ---------------------------------------------------------------- http
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.bin': 'application/octet-stream', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};
function send(req: IncomingMessage, res: ServerResponse, body: unknown, status = 200, cache = 'no-store') {
  const s = Buffer.from(JSON.stringify(body)), gz = s.length > 1200 && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': cache, 'x-content-type-options': 'nosniff', ...(gz ? { 'content-encoding': 'gzip' } : {}) });
  res.end(gz ? gzipSync(s, { level: 5 }) : s);
}
const DIST = join(ROOT, 'dist'), PUB = join(tilesDir(), '..');
{ const of = tilesCity(); if (of && of !== CITY.id) { console.error(`The tiles in ${tilesDir()} were baked for "${of}", and this is "${CITY.id}". Bake this city (npm run bake), or set TILES_DIR.`); process.exit(1); } }
/** Files never change under a running server, so their stats (and brotli of small text) are cached. */
const stats = new Map<string, Stats | null>(); const brs = new Map<string, Buffer>(); const tiles = new BodyCache(+(process.env.TILE_CACHE_MB ?? 96) * 1e6);
const stat = (p: string) => { let x = stats.get(p); if (x === undefined) { try { x = statSync(p); if (!x.isFile()) x = null; } catch { x = null; } if (stats.size > 20000) stats.clear(); stats.set(p, x); } return x; };
const SECURITY = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', 'permissions-policy': 'camera=(), microphone=(), geolocation=()', 'x-frame-options': 'SAMEORIGIN' };
// a form may post nowhere, unless the city has an email signup: then to that one address
const CSP = "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self'; font-src 'self' data:; connect-src 'self' https://cloudflareinsights.com; frame-ancestors 'self'; base-uri 'none'; form-action " + (CITY.newsletter ? new URL(CITY.newsletter.action).origin : "'none'");
/** Absolute URLs for link previews need the public address. Empty becomes the request's own origin, never a bare path. */
const PUBLIC_URL = (process.env.PUBLIC_URL ?? '').replace(/\/+$/, '');
let indexTpl: string | null = null;
let indexHtml: Buffer | null = null;
function index(req: IncomingMessage, res: ServerResponse) {
  indexTpl ??= readFileSync(join(DIST, 'index.html'), 'utf8');
  const origin = pageOrigin(PUBLIC_URL, req.headers.host, req.headers['x-forwarded-host'] as string | undefined, req.headers['x-forwarded-proto'] as string | undefined, TRUST.length > 0);
  const body = PUBLIC_URL ? (indexHtml ??= Buffer.from(indexTpl.replaceAll('%PUBLIC_URL%', origin))) : Buffer.from(indexTpl.replaceAll('%PUBLIC_URL%', origin));
  res.writeHead(200, { ...SECURITY, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'content-security-policy': CSP, 'content-length': String(body.length) }); res.end(req.method === 'HEAD' ? undefined : body);
}
function file(req: IncomingMessage, res: ServerResponse, u: URL) {
  let rel = ''; try { rel = normalize(decodeURIComponent(u.pathname)).replace(/\\/g, '/').replace(/^\/+/, ''); } catch { res.writeHead(400).end(); return; }
  if (rel.includes('\0') || rel.split(/[/\\]/).includes('..')) { res.writeHead(400).end(); return; }
  const city = rel.startsWith('city/'), key = clientKey(req, TRUST); if (!allow(key, city || rel.startsWith('assets/') ? 'tiles' : 'page')) return tooMany(res);
  if (rel === '' || rel === 'index.html') return stat(join(DIST, 'index.html')) ? index(req, res) : void res.writeHead(503, { 'content-type': 'text/plain' }).end('not built yet: npm run build');
  if (/^city\/past\/[^/]+\//.test(rel)) return past(res, rel);
  if (/^city\/tours\/(audio|img)\//.test(rel)) return tourMedia(res, rel);
  if (/^city\/wiki\//.test(rel)) return wiki(req, res, rel);
  for (const root of city ? [PUB] : [DIST]) for (const enc of ['gzip', ''] as const) {
    const f = join(root, rel), p = enc ? f + '.gz' : f; if (!p.startsWith(root)) continue; const st = stat(p); if (!st) continue;
    const tag = `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`, versioned = rel.startsWith('assets/') || (city && u.searchParams.has('v'));
    const head: Record<string, string> = { ...SECURITY, 'content-type': MIME[extname(f)] ?? 'application/octet-stream', etag: tag, 'accept-ranges': 'none', 'cache-control': versioned ? 'public, max-age=31536000, immutable' : rel === 'city/meta.json' || rel === 'city/r/meta.json' || rel === 'city/o/meta.json' || rel === 'city/past/maps.json' || rel === 'city/future/meta.json' || rel === 'city/years/meta.json' || rel === 'city/tours/tours.json' ? 'public, max-age=60, must-revalidate' : 'public, max-age=3600' };
    if (req.headers['if-none-match'] === tag) { res.writeHead(304, head).end(); return; }
    if (!enc && /\.(js|css|svg|json|webmanifest)$/.test(f) && st.size < 3e6 && /\bbr\b/.test(String(req.headers['accept-encoding'] ?? ''))) { let b = brs.get(p); if (!b) brs.set(p, (b = brotliCompressSync(readFileSync(p), { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }))); res.writeHead(200, { ...head, 'content-encoding': 'br', vary: 'accept-encoding', 'content-length': String(b.length) }); res.end(req.method === 'HEAD' ? undefined : b); return; }
    // video needs ranges for Safari
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? '')); if (!enc && m && extname(f) === '.mp4') { const a = +m[1], z = Math.min(m[2] ? +m[2] : st.size - 1, st.size - 1); if (a > z) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }).end(); return; } res.writeHead(206, { ...head, 'accept-ranges': 'bytes', 'content-range': `bytes ${a}-${z}/${st.size}`, 'content-length': String(z - a + 1) }); if (req.method === 'HEAD') res.end(); else pipe(createReadStream(p, { start: a, end: z }), res); return; }
    res.writeHead(200, { ...head, ...(extname(f) === '.mp4' ? { 'accept-ranges': 'bytes' } : {}), ...(enc ? { 'content-encoding': 'gzip' } : {}), 'content-length': String(st.size) }); if (req.method === 'HEAD') { res.end(); return; }
    // small files go out from memory in one write, which is several times cheaper than a file stream under load
    if (st.size <= 400e3) { let b = tiles.get(p); if (b) { res.end(b); return; } const slot = p; readFile(slot).then((x) => { tiles.set(slot, x); res.end(x); }, () => res.destroy()); return; }
    pipe(createReadStream(p), res); return;
  }
  res.writeHead(404, { ...SECURITY, 'content-type': 'text/plain', 'cache-control': city ? 'public, max-age=60' : 'no-store' }).end('not found');
}
function pipe(s: ReturnType<typeof createReadStream>, res: ServerResponse) { s.on('error', () => res.destroy()); res.on('close', () => s.destroy()); s.pipe(res); }

/** Small response cache shared by every client so on-demand lookups never multiply upstream traffic. */
const memo = new Map<string, { at: number; v: Promise<unknown> }>();
function cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
  const m = memo.get(key); if (m && Date.now() - m.at < ttl) return m.v as Promise<T>;
  const v = fn(); memo.delete(key); memo.set(key, { at: Date.now(), v }); v.catch(() => memo.delete(key));
  while (memo.size > 160) memo.delete(memo.keys().next().value!);
  return v;
}
let predictBudget = 3; setInterval(() => { predictBudget = Math.min(3, predictBudget + 1); }, 20000);

const num = (v: string | null, d: number) => { const n = Number(v); return v && Number.isFinite(n) ? n : d; };
async function api(req: IncomingMessage, res: ServerResponse, u: URL) {
  const q = u.searchParams;
  const key = clientKey(req, TRUST), P = u.pathname, cls = P === '/api/stream' ? 'stream' : P.startsWith('/api/history/') || P === '/api/snapshot' ? 'history' : P === '/api/predictions' || P === '/api/img' ? 'lookup' : 'api';
  if (P !== '/api/health' && !allow(key, cls)) return tooMany(res);
  switch (u.pathname) {
    case '/api/stream': if (streams.open(req, res, key) === 'full') tooMany(res, 30); return;
    case '/api/snapshot': { const raw = streams.snapshot().raw; return body(res, await cachedBody('snap', 2000, () => gz(raw, { level: 4 })), 'no-store'); }
    case '/api/health': {
      const up = runners.filter((r) => r.health.state === 'ok').length;
      return send(req, res, { ok: up > 0 });
    }
    // The public panel's own record only: the registry's licence terms, caveats, endpoints, documentation links and
    // activation notes stay server-side (b3d55b6e). Everything the browser reads besides `name` is here by need.
    case '/api/sources': {
      return body(res, await cachedBody('sources', 10000, () => {
        const past = new Map((db?.health() ?? []).map((h) => [h.id, h]));
        return gz(JSON.stringify(sourcesForPanel(registry).map((r) => {
          const h = store.health.get(r.id), p = past.get(r.id);
          return {
            id: r.id,
            name: r.name,
            provider: r.provider,
            category: r.category,
            // the panel groups a source by how urgently it is failing and labels "baked" ones, so state and a baked flag
            class: r.class,
            status: r.status === 'baked' ? 'baked' : r.status === 'needs-key' ? 'needs-key' : 'integrated',
            updateFrequency: r.updateFrequency,
            health: h ? { state: h.state, lastSuccess: h.lastSuccess, entities: h.entities, events: h.events } : null,
            lastSuccess: h?.lastSuccess ?? p?.last_success ?? null,
            reliability: p && p.ok + p.fail ? p.ok / (p.ok + p.fail) : null,
          };
        })));
      }), 'public, max-age=10');
    }
    case '/api/near': {
      const lat = num(q.get('lat'), NaN), lon = num(q.get('lon'), NaN), r = Math.min(num(q.get('r'), 800), 5000);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return send(req, res, { error: 'lat, lon required' }, 400);
      return send(req, res, { entities: store.entityIndex.near(lat, lon, r).slice(0, 60).map((x) => ({ ...x.v, d: Math.round(x.d) })), events: store.eventIndex.near(lat, lon, r).slice(0, 60).map((x) => ({ ...x.v, d: Math.round(x.d) })) });
    }
    case '/api/history/range': return send(req, res, db ? { ...db.range(), density: await cached('density', 60000, async () => db!.density()) } : { from: 0, to: 0, frames: 0, density: [] });
    case '/api/history/block': {
      // whole five-minute blocks: identical for everyone, so the CDN and a small cache absorb replays
      const b = num(q.get('b'), NaN), end = (b + 1) * 300e3; if (!db || !Number.isInteger(b) || b < 5e6 || b > 2e7) return send(req, res, { error: 'bad block' }, 400);
      const closed = end < Date.now() - 20e3, k = `b${b}${closed ? '' : ':' + Math.floor(Date.now() / 15000)}`; let out = blocks.get(k);
      if (!out) { out = await heavy.run(async () => { const hit = blocks.get(k); if (hit) return hit; const f = db!.block(b); const srcOf = (id: string) => id.includes(':') ? id.slice(0, id.indexOf(':')) : id;
        return gz('[' + f.map((x) => { const rows = JSON.parse(gunzipSync(x.body).toString()) as unknown[][]; const kept = rows.filter((r) => !historyExcluded(srcOf(String(r[0])))); return `{"t":${x.t * 1000},"rows":${JSON.stringify(kept)}}`; }).join(',') + ']', { level: 5 }); }); blocks.set(k, out); }
      return body(res, out, closed ? 'public, max-age=86400' : 'public, max-age=10');
    }
    case '/api/history/context': {
      const t = Math.floor(num(q.get('t'), Date.now()) / 300e3) * 300e3;
      return body(res, await cachedBody('ctx' + t, 60000, () => heavy.run(() => gz(JSON.stringify({ env: db?.envAt(t) ?? [], events: [], obs: db?.obsBetween(t - 3600e3, t + 300e3) ?? [] })))), 'public, max-age=60');
    }
    case '/api/predictions': {
      const id = q.get('stop') ?? '';
      if (!/^[\w.-]{1,40}$/.test(id)) return send(req, res, { error: 'bad stop' }, 400);
      const hit = memo.get('p:' + id);
      if (!(hit && Date.now() - hit.at < 25000) && predictBudget <= 0) return send(req, res, { error: 'busy' }, 429);
      // a city that can answer for one stop says so in adapters/transit/_predictions.ts: which feed's context to use, and how
      const p = await cityHelper<{ adapter: string; run(ctx: AdapterContext, stop: string): Promise<unknown> }>('adapters/transit/_predictions.ts', 'PREDICTIONS');
      const r = p && runners.find((x) => x.adapter.id === p.adapter); if (!p || !r) return send(req, res, []);
      return send(req, res, await cached('p:' + id, 25000, () => { predictBudget--; return p.run(r.ctx, id); }));
    }
    case '/api/img': return image(req, res, q);
  }
  send(req, res, { error: 'not found' }, 404);
}

const cachedBody = (k: string, ttl: number, fn: () => Promise<Buffer>) => cached('body:' + k, ttl, fn);
const body = (res: ServerResponse, b: Buffer, cache: string) => { res.writeHead(200, { ...SECURITY, 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': String(b.length), 'cache-control': cache }); res.end(b); };

/** Image relay for radar frames and cameras. Only URLs that live data already references are allowed. */
/**
 * Maps of earlier years stay where their makers serve them. The list a city bakes (past/maps.json) says which exist; this
 * relays one tile of one of them, and lets it be kept for a month so the makers are asked once and the CDN serves the rest.
 */
let pastMaps: Map<string, { url: string; z: [number, number] }> | undefined;
async function past(res: ServerResponse, rel: string) {
  if (!pastMaps) { pastMaps = new Map(); try { for (const m of JSON.parse(readFileSync(join(tilesDir(), 'past/maps.json'), 'utf8')).maps) if (/^https:\/\//.test(m.url)) pastMaps.set(m.id, { url: m.url, z: m.z }); } catch { /* this city has none */ } }
  // the address may end in .png or .jpg: a CDN decides what to keep by that ending, and keeps nothing without one
  const m = /^city\/past\/([a-z0-9-]{3,40})\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})(?:\.(?:png|jpg))?$/.exec(rel), map = m && pastMaps.get(m[1]);
  if (!m || !map || +m[2] < map.z[0] || +m[2] > map.z[1] || +m[3] >= 2 ** +m[2] || +m[4] >= 2 ** +m[2]) { res.writeHead(404, { 'cache-control': 'public, max-age=3600' }).end(); return; }
  try {
    const out = await relay.run(async () => {
      const r = await fetch(map.url.replace('{z}', m[2]).replace('{x}', m[3]).replace('{y}', m[4]), { signal: AbortSignal.timeout(15000), headers: { 'user-agent': userAgent() }, redirect: 'error' });
      if (!r.ok) return null; const b = Buffer.from(await r.arrayBuffer());
      // some tile services label every answer as plain bytes, so the picture is known by how it starts
      const type = b[0] === 0x89 && b[1] === 0x50 ? 'image/png' : b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : ''; return type && b.length <= 3e6 ? { type, b } : null;
    });
    if (!out) { res.writeHead(404, { 'cache-control': 'public, max-age=86400' }).end(); return; }
    res.writeHead(200, { 'content-type': out.type, 'content-length': String(out.b.length), 'cache-control': 'public, max-age=2592000', 'x-content-type-options': 'nosniff' }).end(out.b);
  } catch { res.writeHead(502, { 'cache-control': 'no-store' }).end(); }
}
/**
 * A tour stop's recording or picture stays with its maker. The list a city bakes (tours/tours.json) says where each is;
 * this relays one, and lets it be kept for a month. Only what the list names can be asked for.
 */
let tourList: Map<string, { a?: string | null; i?: [string, string, string] | null }[]> | undefined;
async function tourMedia(res: ServerResponse, rel: string) {
  if (!tourList) { tourList = new Map(); try { for (const t of JSON.parse(readFileSync(join(tilesDir(), 'tours/tours.json'), 'utf8')).tours) tourList.set(t.id, t.stops); } catch { /* this city has none */ } }
  const m = /^city\/tours\/(audio|img)\/([a-z0-9-]{1,60})\/(\d{1,3})\.(mp3|jpg)$/.exec(rel), stop = m && tourList.get(m[2])?.[+m[3]], url = m && stop ? (m[1] === 'audio' ? stop.a : stop.i?.[0]) : null;
  if (!m || !url || !/^https:\/\//.test(url)) { res.writeHead(404, { 'cache-control': 'public, max-age=3600' }).end(); return; }
  try {
    const out = await relay.run(async () => {
      const r = await fetch(url, { signal: AbortSignal.timeout(30000), headers: { 'user-agent': userAgent() }, redirect: 'follow' }); if (!r.ok) return null; const b = Buffer.from(await r.arrayBuffer());
      const type = m[1] === 'img' ? (b[0] === 0x89 && b[1] === 0x50 ? 'image/png' : b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : '') : (b.subarray(0, 3).toString('latin1') === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) ? 'audio/mpeg' : '');
      return type && b.length <= (m[1] === 'img' ? 8e6 : 30e6) ? { type, b } : null;
    });
    if (!out) { res.writeHead(404, { 'cache-control': 'public, max-age=3600' }).end(); return; }
    res.writeHead(200, { 'content-type': out.type, 'content-length': String(out.b.length), 'cache-control': 'public, max-age=2592000', 'x-content-type-options': 'nosniff' }).end(out.b);
  } catch { res.writeHead(502, { 'cache-control': 'no-store' }).end(); }
}
/**
 * What Wikipedia says about a building. The records a city bakes name the items (r/wiki.json: Wikidata id to article title
 * and picture file); for one of those this fetches the article's opening words with the picture's maker and licence
 * (<id>.json), or the picture itself at a modest size (<id>.jpg). Each is asked for when a card is opened and kept a day.
 */
let wikiList: Map<string, [string | null, string | null]> | undefined; const wikiKept = new Map<string, { t: number; v: any }>();
async function wiki(req: IncomingMessage, res: ServerResponse, rel: string) {
  if (!wikiList) { try { wikiList = new Map(Object.entries(JSON.parse(readFileSync(join(tilesDir(), 'r/wiki.json'), 'utf8')))); } catch { wikiList = new Map(); } }
  const m = /^city\/wiki\/(Q\d{1,12})\.(json|jpg)$/.exec(rel), it = m && wikiList.get(m[1]);
  if (!m || !it) { res.writeHead(404, { 'cache-control': 'public, max-age=3600' }).end(); return; }
  const [title, file] = it, get = (u: string) => fetch(u, { signal: AbortSignal.timeout(15000), headers: { 'user-agent': userAgent(), accept: 'application/json' }, redirect: 'follow' });
  const imgType = (b: Buffer) => b[0] === 0x89 && b[1] === 0x50 ? 'image/png' : b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : b.length > 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP' ? 'image/webp' : '';
  const fetchImg = (u: string) => relay.run(async () => { const r = await get(u); if (!r.ok) return null; const b = Buffer.from(await r.arrayBuffer()), type = imgType(b); return type && b.length <= 4e6 ? { type, b } : null; });
  const langM = title ? /^([a-z]{2,3}):(.+)$/.exec(title) : null;
  const lang = langM ? langM[1] : 'en', rawTitle = langM ? langM[2] : title;
  try {
    if (m[2] === 'jpg') {
      let out = file ? await fetchImg('https://commons.wikimedia.org/wiki/Special:FilePath/' + encodeURIComponent(file) + '?width=640') : null;
      if (!out) {
        let thumb: string | undefined = wikiKept.get(m[1])?.v?._thumb;
        if (!thumb && rawTitle) {
          const sum = await relay.run(async () => { const r = await get(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/` + encodeURIComponent(rawTitle.replace(/ /g, '_'))); return r.ok ? (await r.json()) as any : null; });
          if (typeof sum?.thumbnail?.source === 'string' && sum.thumbnail.source.startsWith('https://upload.wikimedia.org/')) thumb = sum.thumbnail.source;
        }
        if (thumb && /^https:\/\/upload\.wikimedia\.org\//.test(thumb)) out = await fetchImg(thumb);
      }
      if (!out) { res.writeHead(404, { 'cache-control': 'public, max-age=3600' }).end(); return; }
      res.writeHead(200, { 'content-type': out.type, 'content-length': String(out.b.length), 'cache-control': 'public, max-age=2592000', 'x-content-type-options': 'nosniff' }).end(out.b); return;
    }
    let k = wikiKept.get(m[1]);
    if (!k || Date.now() - k.t > 864e5) {
      const v: any = { name: rawTitle ?? null, text: null, about: null, url: null, picture: !!file, by: null, licence: null, page: file ? 'https://commons.wikimedia.org/wiki/File:' + encodeURIComponent(file.replace(/ /g, '_')) : null };
      const plain = (h: unknown) => String(h ?? '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
      await relay.run(async () => {
        if (rawTitle) { const r = await get(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/` + encodeURIComponent(rawTitle.replace(/ /g, '_'))); if (r.ok) { const j: any = await r.json(); v.text = typeof j.extract === 'string' ? j.extract.slice(0, 1400) : null; v.about = typeof j.description === 'string' ? j.description.slice(0, 160) : null; v.url = j.content_urls?.desktop?.page ?? null; if (typeof j.thumbnail?.source === 'string' && j.thumbnail.source.startsWith('https://upload.wikimedia.org/')) { v._thumb = j.thumbnail.source; if (!file) { v.picture = true; v.page = v.url; } } } }
        if (file) { const r = await get('https://commons.wikimedia.org/w/api.php?action=query&format=json&prop=imageinfo&iiprop=extmetadata&titles=' + encodeURIComponent('File:' + file)); if (r.ok) { const j: any = await r.json(), e = (Object.values(j.query?.pages ?? {})[0] as any)?.imageinfo?.[0]?.extmetadata; v.by = plain(e?.Artist?.value) || null; v.licence = plain(e?.LicenseShortName?.value) || null; } }
      });
      if (!v.text && !v.picture) { res.writeHead(404, { 'cache-control': 'public, max-age=3600' }).end(); return; }
      if (wikiKept.size > 400) wikiKept.delete(wikiKept.keys().next().value!); wikiKept.set(m[1], (k = { t: Date.now(), v }));
    }
    const { _thumb: _, ...pub } = k.v;
    return send(req, res, pub, 200, 'public, max-age=86400');
  } catch { res.writeHead(502, { 'cache-control': 'no-store' }).end(); }
}
async function image(req: IncomingMessage, res: ServerResponse, q: URLSearchParams) {
  const url = q.get('u') ?? '';
  if (!allowedImage(url)) return send(req, res, { error: 'not allowed' }, 403);
  try {
    const { type, body } = await cached('i:' + url, 60000, () => relay.run(async () => {
      const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'user-agent': userAgent() }, redirect: 'error' });
      const type = r.headers.get('content-type') ?? '';
      if (!r.ok || !/^image\/(png|jpe?g|gif|webp)/.test(type)) throw new Error('upstream ' + r.status);
      const body = Buffer.from(await r.arrayBuffer()); if (body.length > 6e6) throw new Error('too large');
      return { type, body };
    }));
    res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=60', 'x-content-type-options': 'nosniff' }).end(body);
  } catch { res.writeHead(502).end(); }
}
let imgAt = 0, imgSet = new Set<string>(), imgPrefix: string[] = [];
function allowedImage(url: string) {
  if (!url.startsWith('https://')) return false;
  if (Date.now() - imgAt > 15000) {
    imgAt = Date.now(); imgSet = new Set(); imgPrefix = [];
    for (const e of store.entities.values() as Iterable<Entity>) if (typeof e.props.image === 'string') imgSet.add(e.props.image);
    const r: any = store.envs.get('radar')?.value;
    if (r) { if (r.url) imgSet.add(r.url); for (const f of r.frames ?? []) if (f.url) imgSet.add(f.url); for (const u of [r.template, r.url, ...(r.frames ?? []).map((f: any) => f.url)]) { const i = typeof u === 'string' ? u.indexOf('{') : -1; if (i > 12) imgPrefix.push(u.slice(0, i)); } }
  }
  return imgSet.has(url) || imgPrefix.some((p) => url.startsWith(p) && !url.includes('..'));
}

const server = createServer({ keepAliveTimeout: 65000, headersTimeout: 15000, requestTimeout: 20000, maxHeaderSize: 16384 }, (req, res) => {
  tally.req++; let u: URL; try { u = new URL(req.url ?? '/', 'http://x'); } catch { res.writeHead(400).end(); return; }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
  if (u.pathname === '/healthz') { send(req, res, { ok: true }); return; }
  const fail = (e: unknown) => { if (e instanceof Busy) return res.headersSent ? void res.destroy() : tooMany(res, 5); tally.err++; console.error(u.pathname, e); if (!res.headersSent) send(req, res, { error: 'internal' }, 500); else res.destroy(); };
  if (u.pathname.startsWith('/api/')) api(req, res, u).catch(fail); else try { file(req, res, u); } catch (e) { fail(e); }
});
server.maxConnections = +(process.env.MAX_CONNECTIONS ?? 2000); server.on('clientError', (_e, sock) => { if (sock.writable) sock.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n'); });
// own the port before polling: a second copy must never query every source twice
server.on('error', (e) => { console.error('cannot serve:', e); process.exit(1); });
server.listen(PORT, HOST, () => { console.log(`${CITY.title} server on http://localhost:${PORT}`); startPolling(); });

process.on('unhandledRejection', (e) => console.error('unhandled', e));
let faults = 0; setInterval(() => { faults = 0; }, 60000).unref();
process.on('uncaughtException', (e) => { console.error('uncaught', e); if (++faults > 20) process.exit(1); }); // repeated faults: let the supervisor start clean
let closing = false;
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => {
  if (closing) process.exit(0); closing = true;
  runners.forEach((r) => r.stop()); timers.forEach(clearInterval);
  safe('final', () => { db?.writeEvents(store, seen); db?.close(); })();
  streams.closeAll(); server.closeIdleConnections(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500);
});
