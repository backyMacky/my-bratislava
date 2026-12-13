import { defineAdapter, ts } from '../../../../server/src/core/adapter.ts';

/**
 * Live European precipitation radar over Bratislava from RainViewer's public API.
 * Tile z=8, x=140, y=88 spans 16.875°..18.28125° E, 47.9899°..48.9225° N, covering all of Bratislava
 * and the Little Carpathians with a single 256×256 transparent PNG tile.
 */
const Z = 8, X = 140, Y = 88;
const tileLon = (x: number, z: number) => (x / 2 ** z) * 360 - 180;
const tileLat = (y: number, z: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;

export const BBOX = {
  west: +tileLon(X, Z).toFixed(5),
  east: +tileLon(X + 1, Z).toFixed(5),
  north: +tileLat(Y, Z).toFixed(5),
  south: +tileLat(Y + 1, Z).toFixed(5),
};

export default defineAdapter({
  id: 'radar',
  intervalMs: 5 * 60e3,
  staleAfterMs: 30 * 60e3,
  async poll(ctx) {
    const d = await ctx.json<any>('https://api.rainviewer.com/public/weather-maps.json');
    const host = typeof d?.host === 'string' && d.host.startsWith('https://') ? d.host : 'https://tilecache.rainviewer.com';
    const latest = d?.radar?.past?.at(-1);
    const t = ts(latest?.time);
    const path = typeof latest?.path === 'string' ? latest.path : '';
    if (!t || !path) throw new Error('no RainViewer radar frame');
    const url = `${host}${path}/256/${Z}/${X}/${Y}/2/1_1.png`;
    ctx.env('radar', {
      provider: 'RainViewer European radar composite',
      url,
      bounds: BBOX,
      width: 256,
      height: 256,
      cors: { url: true },
      units: 'dBZ reflectivity',
      attribution: 'Radar: RainViewer',
    }, t);
  },
});
