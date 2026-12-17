import { defineAdapter, ts } from '../../../../server/src/core/adapter.ts';

/**
 * Live European precipitation radar over Bratislava from RainViewer's public API.
 * Tile z=8, x=140, y=88 spans 16.875°..18.28125° E, 47.98992°..48.9225° N, covering all of Bratislava
 * and the Little Carpathians with a single 256×256 transparent PNG tile.
 */
export const TILE = { z: 8, x: 140, y: 88 } as const;
const DEFAULT_HOST = 'https://tilecache.rainviewer.com';
const SAFE_PATH = /^\/[a-zA-Z0-9/_.-]+$/;
const MAX_FRAME_AGE_MS = 2 * 3600e3;
const MAX_FUTURE_SKEW_MS = 5 * 60e3;

const tileLon = (x: number, z: number) => (x / 2 ** z) * 360 - 180;
const tileLat = (y: number, z: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;

export const BBOX = Object.freeze({
  west: +tileLon(TILE.x, TILE.z).toFixed(5),
  east: +tileLon(TILE.x + 1, TILE.z).toFixed(5),
  north: +tileLat(TILE.y, TILE.z).toFixed(5),
  south: +tileLat(TILE.y + 1, TILE.z).toFixed(5),
});

function sanitizeHost(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.startsWith('https://')) return DEFAULT_HOST;
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' && (u.hostname === 'rainviewer.com' || u.hostname.endsWith('.rainviewer.com'))) {
      return u.origin;
    }
  } catch {
    // ignore malformed host
  }
  return DEFAULT_HOST;
}

function isSafeRadarPath(p: unknown): p is string {
  return typeof p === 'string' && p.length > 1 && p.length <= 160 && SAFE_PATH.test(p) && !p.includes('..');
}

export interface SelectedRadarFrame {
  host: string;
  path: string;
  t: number;
  url: string;
  nowcastUrl?: string;
  nowcastTime?: number;
  frameKey: string;
}

/** Pick the newest valid past composite radar frame (and optional leading nowcast frame) from RainViewer JSON. */
export function selectRadarFrame(d: any, now = Date.now()): SelectedRadarFrame | undefined {
  const host = sanitizeHost(d?.host);
  const past: any[] = Array.isArray(d?.radar?.past) ? d.radar.past : [];

  let bestT = -Infinity;
  let bestPath = '';
  for (const frame of past) {
    const t = ts(frame?.time);
    const path = frame?.path;
    if (!t || !isSafeRadarPath(path)) continue;
    if (t > now + MAX_FUTURE_SKEW_MS || now - t > MAX_FRAME_AGE_MS) continue;
    if (t > bestT) {
      bestT = t;
      bestPath = path;
    }
  }
  if (!bestPath || !Number.isFinite(bestT)) return undefined;

  let nowcastUrl: string | undefined;
  let nowcastTime: number | undefined;
  const nowcast: any[] = Array.isArray(d?.radar?.nowcast) ? d.radar.nowcast : [];
  for (const nf of nowcast) {
    const nt = ts(nf?.time);
    if (nt && nt > bestT && isSafeRadarPath(nf?.path)) {
      nowcastTime = nt;
      nowcastUrl = `${host}${nf.path}/256/${TILE.z}/${TILE.x}/${TILE.y}/2/1_1.png`;
      break;
    }
  }

  const url = `${host}${bestPath}/256/${TILE.z}/${TILE.x}/${TILE.y}/2/1_1.png`;
  return {
    host,
    path: bestPath,
    t: bestT,
    url,
    ...(nowcastUrl ? { nowcastUrl, nowcastTime } : {}),
    frameKey: `${bestT}:${bestPath}:${nowcastTime ?? ''}`,
  };
}

let lastRadarFrameKey = '';

export function resetRadarMemo(): void {
  lastRadarFrameKey = '';
}

export default defineAdapter({
  id: 'radar',
  intervalMs: 5 * 60e3,
  staleAfterMs: 30 * 60e3,
  async poll(ctx) {
    const now = Date.now();
    const d = await ctx.json<any>('https://api.rainviewer.com/public/weather-maps.json');
    const frame = selectRadarFrame(d, now);
    if (!frame) throw new Error('no RainViewer radar frame');

    // RainViewer publishes new radar composites every 10 min; skip re-emitting unchanged frames on 5-min polls
    if (frame.frameKey === lastRadarFrameKey && ctx.getEnv('radar')?.t === frame.t) {
      return;
    }
    lastRadarFrameKey = frame.frameKey;

    ctx.env(
      'radar',
      {
        provider: 'RainViewer European radar composite',
        url: frame.url,
        ...(frame.nowcastUrl ? { nowcastUrl: frame.nowcastUrl, nowcastTime: frame.nowcastTime } : {}),
        tile: TILE,
        bounds: BBOX,
        width: 256,
        height: 256,
        cors: { url: true },
        units: 'dBZ reflectivity',
        attribution: 'Radar: RainViewer',
      },
      frame.t,
    );
  },
});
