import { defineAdapter, ts } from '../../../../server/src/core/adapter.ts';
import { readings } from '../../../../server/src/adapters/env/_readings.ts';
import type { Entity } from '../../../../shared/model.ts';

/** Five Bratislava boroughs sampled from Open-Meteo's European CAMS Air Quality model (CC BY 4.0). */
const SITES: [id: string, name: string, lat: number, lon: number][] = [
  ['stare-mesto', 'Air quality · Staré Mesto', 48.1438, 17.1082],
  ['petrzalka', 'Air quality · Petržalka', 48.117, 17.108],
  ['ruzinov', 'Air quality · Ružinov', 48.153, 17.155],
  ['karlova-ves', 'Air quality · Karlova Ves', 48.157, 17.055],
  ['raca', 'Air quality · Rača', 48.206, 17.154],
];

const LATS = SITES.map((s) => s[2]).join(',');
const LONS = SITES.map((s) => s[3]).join(',');
const URL = `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${LATS}&longitude=${LONS}&current=european_aqi,pm2_5,pm10,nitrogen_dioxide,ozone,uv_index&timeformat=unixtime`;

export function aqiBand(eaqi: number): string {
  if (eaqi <= 20) return 'Good';
  if (eaqi <= 40) return 'Fair';
  if (eaqi <= 60) return 'Moderate';
  if (eaqi <= 80) return 'Poor';
  if (eaqi <= 100) return 'Very poor';
  return 'Extremely poor';
}

export default defineAdapter({
  id: 'bratislava-air-quality',
  intervalMs: 15 * 60e3,
  staleAfterMs: 2 * 3600e3,
  async poll(ctx) {
    const raw = await ctx.json<any>(URL);
    const list: any[] = Array.isArray(raw) ? raw : [raw];
    const out: Entity[] = [];
    let centerEaqi: number | undefined, centerPm25: number | undefined, centerT = 0;

    for (let i = 0; i < SITES.length && i < list.length; i++) {
      const [id, name, lat, lon] = SITES[i];
      const cur = list[i]?.current;
      const t = ts(cur?.time) ?? Date.now();
      const eaqi = Number(cur?.european_aqi);
      if (!Number.isFinite(eaqi)) continue;
      const rows: [string, number, string][] = [['European AQI', eaqi, 'EAQI']];
      if (Number.isFinite(Number(cur.pm2_5))) rows.push(['PM2.5', Number(cur.pm2_5), 'µg/m³']);
      if (Number.isFinite(Number(cur.pm10))) rows.push(['PM10', Number(cur.pm10), 'µg/m³']);
      if (Number.isFinite(Number(cur.nitrogen_dioxide))) rows.push(['NO₂', Number(cur.nitrogen_dioxide), 'µg/m³']);
      if (Number.isFinite(Number(cur.ozone))) rows.push(['O₃', Number(cur.ozone), 'µg/m³']);
      if (Number.isFinite(Number(cur.uv_index))) rows.push(['UV index', Number(cur.uv_index), '']);

      if (i === 0) {
        centerEaqi = eaqi;
        centerPm25 = Number.isFinite(Number(cur.pm2_5)) ? Number(cur.pm2_5) : undefined;
        centerT = t;
      }

      out.push({
        id: 'bratislava-air-quality:' + id,
        kind: 'sensor',
        source: 'bratislava-air-quality',
        basis: 'estimated',
        label: name,
        lat,
        lon,
        t,
        props: {
          readings: readings(rows),
          status: `${Math.round(eaqi)} EAQI (${aqiBand(eaqi)})`,
          url: 'https://open-meteo.com/en/docs/air-quality-api',
        },
      });
    }
    if (!out.length) throw new Error('no Bratislava air quality readings');
    if (centerEaqi != null) ctx.env('bratislavaAir', { eaqi: centerEaqi, band: aqiBand(centerEaqi), pm25: centerPm25 }, centerT, 'estimated');
    ctx.setEntities(out);
  },
});
