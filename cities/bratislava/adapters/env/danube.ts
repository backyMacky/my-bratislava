import { defineAdapter } from '../../../../server/src/core/adapter.ts';
import { readings } from '../../../../server/src/adapters/env/_readings.ts';
import type { Entity } from '../../../../shared/model.ts';

/** Danube and Little Danube hydrological stations in Bratislava (SHMÚ / Slovakia Ministry of Environment via Pegelalarm). */
const STATIONS = ['5140-sk', '5127-sk', '5150-sk'] as const;
const URL = 'https://api.pegelalarm.at/api/station/1.0/list?' + STATIONS.map((id) => `commonid=${id}`).join('&');

const LABELS: Record<string, string> = {
  '5140-sk': 'Danube at Bratislava',
  '5127-sk': 'Danube at Devín',
  '5150-sk': 'Little Danube at Malé Pálenisko',
};

/** Parse Pegelalarm's 'DD.MM.YYYYTHH:mm:ss+0000' timestamp to epoch ms. */
export function parsePegelDate(s: unknown): number | undefined {
  if (typeof s !== 'string') return undefined;
  const m = /^(\d{2})\.(\d{2})\.(\d{4})T(\d{2}):(\d{2}):(\d{2})([+-]\d{2})(\d{2})$/.exec(s.trim());
  if (!m) {
    const d = Date.parse(s);
    return Number.isFinite(d) ? d : undefined;
  }
  const iso = `${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:${m[6]}${m[7]}:${m[8]}`;
  const d = Date.parse(iso);
  return Number.isFinite(d) ? d : undefined;
}

export function parseDanubeStations(stations: any[], now = Date.now()): { entities: Entity[]; main?: { stageCm: number; stageM: number; trend?: string; warnCm?: number; alarmCm?: number; t: number } } {
  const entities: Entity[] = [];
  let main: { stageCm: number; stageM: number; trend?: string; warnCm?: number; alarmCm?: number; t: number } | undefined;

  for (const s of stations ?? []) {
    const id = String(s.commonid ?? '');
    const lat = Number(s.latitude), lon = Number(s.longitude);
    if (!id || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const h = (s.data ?? []).find((d: any) => /height/i.test(String(d.type ?? '')));
    const q = (s.data ?? []).find((d: any) => /flow|m3/i.test(String(d.type ?? '')));
    const cm = Number(h?.value);
    if (!Number.isFinite(cm)) continue;
    const t = parsePegelDate(h?.sourceDate) ?? parsePegelDate(h?.requestDate) ?? now;
    const trend = typeof s.style?.state === 'string' ? s.style.state : s.trend > 0 ? 'rising' : s.trend < 0 ? 'falling' : 'steady';
    const rows: [string, number, string][] = [['Water level', cm, 'cm']];
    if (q && Number.isFinite(Number(q.value))) rows.push(['Discharge', Number(q.value), 'm³/s']);
    if (Number.isFinite(Number(s.defaultWarnValueCm))) rows.push(['1st flood level', Number(s.defaultWarnValueCm), 'cm']);
    if (Number.isFinite(Number(s.defaultAlarmValueCm))) rows.push(['2nd flood level', Number(s.defaultAlarmValueCm), 'cm']);

    entities.push({
      id: 'danube-gauges:' + id,
      kind: 'gauge',
      source: 'danube-gauges',
      basis: 'observed',
      label: LABELS[id] ?? s.name ?? id,
      lat,
      lon,
      t,
      props: {
        readings: readings(rows),
        status: `${Math.round(cm)} cm (${trend})`,
        trend,
        riverKm: s.positionKm ?? undefined,
        provider: s.dataProviderName ?? 'SHMÚ',
        url: 'https://www.shmu.sk/en/?page=1&id=hydro_vod_all',
      },
    });

    if (id === '5140-sk') {
      main = {
        stageCm: cm,
        stageM: +(cm / 100).toFixed(2),
        trend,
        warnCm: Number.isFinite(Number(s.defaultWarnValueCm)) ? Number(s.defaultWarnValueCm) : 650,
        alarmCm: Number.isFinite(Number(s.defaultAlarmValueCm)) ? Number(s.defaultAlarmValueCm) : 750,
        t,
      };
    }
  }
  return { entities, main };
}

export default defineAdapter({
  id: 'danube-gauges',
  intervalMs: 15 * 60e3,
  staleAfterMs: 2 * 3600e3,
  async poll(ctx) {
    const d = await ctx.json<any>(URL, { headers: { 'x-app-name': 'open-data-client' } });
    const { entities, main } = parseDanubeStations(d?.payload?.stations ?? []);
    if (!entities.length) throw new Error('no Danube river gauge readings');
    if (main) ctx.env('river', { site: '5140-sk', ...main }, main.t);
    ctx.setEntities(entities);
  },
});
