import { defineAdapter } from '../../../../server/src/core/adapter.ts';
import { readings } from '../../../../server/src/adapters/env/_readings.ts';
import type { Entity } from '../../../../shared/model.ts';

/** SHMÚ ALADIN 4.5 km 87L Bratislava stations (no API key). */
const STATIONS: [id: number, name: string, lat: number, lon: number][] = [
  [32737, 'SHMÚ ALADIN · Bratislava centrum', 48.156, 17.105],
  [31357, 'SHMÚ ALADIN · Bratislava letisko', 48.172, 17.2],
  [31176, 'SHMÚ ALADIN · Koliba', 48.168, 17.106],
  [31175, 'SHMÚ ALADIN · Lamač', 48.195, 17.052],
];

export default defineAdapter({
  id: 'shmu-aladin',
  intervalMs: 15 * 60e3,
  staleAfterMs: 2 * 3600e3,
  async poll(ctx) {
    const out: Entity[] = [];
    for (const [sid, name, lat, lon] of STATIONS) {
      try {
        const d = await ctx.json<any>(`https://shmu.bmikuska.com/api/v1/now?station=${sid}`);
        const cur = d?.current;
        if (!cur?.main) continue;
        const temp = Number(cur.main.temp);
        const wind = Number(cur.wind?.speed);
        const gust = Number(cur.wind?.gust);
        const pres = Number(cur.main.pressure);
        const rain = Number(cur.rain?.['1h']);
        const clouds = Number(cur.clouds?.all);
        const t = cur.dt ? Number(cur.dt) * 1000 : Date.now();
        const rows: [string, number, string][] = [];
        if (Number.isFinite(temp)) rows.push(['Temperature', Number(temp.toFixed(1)), '°C']);
        if (Number.isFinite(wind)) rows.push(['Wind', Number(wind.toFixed(1)), 'm/s']);
        if (Number.isFinite(gust)) rows.push(['Wind gust', Number(gust.toFixed(1)), 'm/s']);
        if (Number.isFinite(pres)) rows.push(['Pressure', Math.round(pres), 'hPa']);
        if (Number.isFinite(rain) && rain > 0) rows.push(['Rain (1h)', Number(rain.toFixed(2)), 'mm']);
        if (Number.isFinite(clouds)) rows.push(['Cloud cover', Math.round(clouds), '%']);
        const desc = cur.weather?.[0]?.description;
        out.push({
          id: `shmu-aladin:${sid}`,
          kind: 'gauge',
          lat,
          lon,
          label: name,
          t,
          source: 'shmu-aladin',
          basis: 'estimated',
          props: {
            station: sid,
            model: d.meta?.model ?? 'ALADIN SHMU/SK 4.5km',
            conditions: desc,
            readings: readings(rows),
          },
        });
      } catch {
        // skip single station transient failure
      }
    }
    if (!out.length) throw new Error('no SHMÚ ALADIN readings');
    ctx.setEntities(out);
  },
});
