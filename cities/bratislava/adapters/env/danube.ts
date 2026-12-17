import { defineAdapter } from '../../../../server/src/core/adapter.ts';
import { readings } from '../../../../server/src/adapters/env/_readings.ts';
import { inBounds, type Entity } from '../../../../shared/model.ts';

/**
 * Ten live SHMÚ hydrological gauges across Bratislava's Danube mainstem, Little Danube,
 * Mosoni Danube, and Little Carpathians streams via Pegelalarm public telemetry.
 */
export const STATIONS = [
  '5140-sk', // Danube at Bratislava (Staré Mesto)
  '5127-sk', // Danube at Devín (Morava confluence)
  '5128-sk', // Danube at Devín-Lom
  '5141-sk', // Danube at Rusovce
  '5138-sk', // Danube at Čunovo Reservoir
  '5149-sk', // Danube at Hamuliakovo
  '5150-sk', // Little Danube at Malé Pálenisko
  '5157-sk', // Mosoni Danube at Čunovo
  '5130-sk', // Vydrica stream at Spariská (Little Carpathians)
  '5180-sk', // Račiansky potok at Vajnory
] as const;

const KNOWN_IDS = new Set<string>(STATIONS);
const URL = 'https://api.pegelalarm.at/api/station/1.0/list?' + STATIONS.map((id) => `commonid=${id}`).join('&');

const LABELS: Record<string, string> = {
  '5140-sk': 'Danube at Bratislava',
  '5127-sk': 'Danube at Devín',
  '5128-sk': 'Danube at Devín-Lom',
  '5141-sk': 'Danube at Rusovce',
  '5138-sk': 'Danube at Čunovo Reservoir',
  '5149-sk': 'Danube at Hamuliakovo',
  '5150-sk': 'Little Danube at Malé Pálenisko',
  '5157-sk': 'Mosoni Danube at Čunovo',
  '5130-sk': 'Vydrica at Spariská',
  '5180-sk': 'Račiansky potok at Vajnory',
};

/** Official SHMÚ 1st / 2nd / 3rd flood alert thresholds (cm) where published. */
const FLOOD_THRESHOLDS_CM: Record<string, [warn: number, alarm: number, emergency: number]> = {
  '5140-sk': [650, 750, 850],
  '5127-sk': [670, 760, 860],
};

const MIN_VALID_STAGE_CM = -150;
const MAX_VALID_STAGE_CM = 1500;
const MAX_STALE_AGE_MS = 48 * 3600e3;
const MAX_FUTURE_SKEW_MS = 15 * 60e3;

export interface StageSample {
  cm: number;
  t: number;
}

/** Keeps the two most recent distinct upstream timestamps per station so cm/h rate persists across polls between upstream updates. */
export interface StationHistory {
  latest: StageSample;
  older?: StageSample;
}

export interface DanubeMainSummary {
  stageCm: number;
  stageM: number;
  trend?: string;
  warnCm?: number;
  alarmCm?: number;
  emergencyCm?: number;
  floodDegree: 0 | 1 | 2 | 3;
  rateCmPerHr?: number;
  activeGauges: number;
  t: number;
}

const prevStageByStation = new Map<string, StationHistory>();

export function resetDanubeHistory(): void {
  prevStageByStation.clear();
}

function recordStationSample(id: string, cm: number, t: number): void {
  const cur = prevStageByStation.get(id);
  if (!cur) {
    prevStageByStation.set(id, { latest: { cm, t } });
    return;
  }
  if (t > cur.latest.t) {
    prevStageByStation.set(id, { older: cur.latest, latest: { cm, t } });
  } else if (t === cur.latest.t) {
    cur.latest = { cm, t };
  }
}

function resolveBaselineSample(
  entry: StageSample | StationHistory | undefined,
  currentT: number,
): StageSample | undefined {
  if (!entry) return undefined;
  if ('latest' in entry) {
    if (currentT > entry.latest.t) return entry.latest;
    if (currentT === entry.latest.t) return entry.older;
    return undefined;
  }
  return currentT > entry.t ? entry : undefined;
}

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

/** Classify SHMÚ flood alert degree (0 = normal, 1 = watch, 2 = alert, 3 = emergency). */
export function classifyFloodDegree(
  cm: number,
  warnCm?: number,
  alarmCm?: number,
  emergencyCm?: number,
): 0 | 1 | 2 | 3 {
  if (emergencyCm != null && Number.isFinite(emergencyCm) && cm >= emergencyCm) return 3;
  if (alarmCm != null && Number.isFinite(alarmCm) && cm >= alarmCm) return 2;
  if (warnCm != null && Number.isFinite(warnCm) && cm >= warnCm) return 1;
  return 0;
}

export function parseDanubeStations(
  stations: any[],
  now?: number,
  prevReadings?: ReadonlyMap<string, StageSample | StationHistory>,
): { entities: Entity[]; main?: DanubeMainSummary } {
  const checkStale = now !== undefined;
  const refNow = now ?? Date.now();
  const entities: Entity[] = [];
  const seen = new Set<string>();
  let main: DanubeMainSummary | undefined;

  for (const s of stations ?? []) {
    const id = String(s?.commonid ?? '').trim();
    if (!id || seen.has(id)) continue;
    const lat = Number(s?.latitude), lon = Number(s?.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !inBounds(lat, lon, 0.02)) continue;

    const dataArr = Array.isArray(s?.data) ? s.data : [];
    const h = dataArr.find((d: any) => /height/i.test(String(d?.type ?? '')));
    const q = dataArr.find((d: any) => /flow|m3/i.test(String(d?.type ?? '')));
    if (h?.value == null || h?.value === '') continue;
    const cm = Number(h.value);
    if (!Number.isFinite(cm) || cm < MIN_VALID_STAGE_CM || cm > MAX_VALID_STAGE_CM) continue;

    const sourceTs = parsePegelDate(h?.sourceDate) ?? parsePegelDate(h?.requestDate);
    if (checkStale && sourceTs !== undefined) {
      if (refNow - sourceTs > MAX_STALE_AGE_MS || sourceTs - refNow > MAX_FUTURE_SKEW_MS) continue;
    }
    const t = sourceTs ?? refNow;
    seen.add(id);

    const defaults = FLOOD_THRESHOLDS_CM[id];
    const rawWarn = Number(s?.defaultWarnValueCm);
    const rawAlarm = Number(s?.defaultAlarmValueCm);
    const warnCm = Number.isFinite(rawWarn) && rawWarn > 0 ? rawWarn : defaults?.[0];
    const alarmCm = Number.isFinite(rawAlarm) && rawAlarm > 0 ? rawAlarm : defaults?.[1];
    const emergencyCm =
      defaults?.[2] ?? (warnCm != null && alarmCm != null && alarmCm > warnCm ? alarmCm + (alarmCm - warnCm) : undefined);

    const floodDegree = classifyFloodDegree(cm, warnCm, alarmCm, emergencyCm);

    let rateCmPerHr: number | undefined;
    const prev = resolveBaselineSample(prevReadings?.get(id), t);
    if (prev && t > prev.t) {
      const dtHours = (t - prev.t) / 3600e3;
      if (dtHours >= 1 / 12 && dtHours <= 6) {
        const rawRate = (cm - prev.cm) / dtHours;
        if (Number.isFinite(rawRate) && Math.abs(rawRate) <= 120) {
          rateCmPerHr = +rawRate.toFixed(1);
        }
      }
    }

    const trend =
      typeof s?.style?.state === 'string' && s.style.state
        ? s.style.state
        : rateCmPerHr != null && Math.abs(rateCmPerHr) >= 0.5
          ? rateCmPerHr > 0
            ? 'rising'
            : 'falling'
          : s?.trend > 0
            ? 'rising'
            : s?.trend < 0
              ? 'falling'
              : 'steady';

    const rows: [string, number, string][] = [['Water level', cm, 'cm']];
    if (rateCmPerHr != null) rows.push(['Stage rate', rateCmPerHr, 'cm/h']);
    if (q?.value != null && q.value !== '' && Number.isFinite(Number(q.value)) && Number(q.value) >= 0) {
      rows.push(['Discharge', Number(q.value), 'm³/s']);
    }
    if (warnCm != null) rows.push(['1st flood level', warnCm, 'cm']);
    if (alarmCm != null) rows.push(['2nd flood level', alarmCm, 'cm']);
    if (emergencyCm != null) rows.push(['3rd flood level', emergencyCm, 'cm']);

    const rateSuffix =
      rateCmPerHr != null && Math.abs(rateCmPerHr) >= 0.5
        ? `, ${rateCmPerHr > 0 ? '+' : ''}${rateCmPerHr} cm/h`
        : '';
    const degreeSuffix = floodDegree > 0 ? ` · ${floodDegree === 1 ? '1st' : floodDegree === 2 ? '2nd' : '3rd'} flood level` : '';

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
        status: `${Math.round(cm)} cm (${trend}${rateSuffix})${degreeSuffix}`,
        trend,
        floodDegree,
        ...(rateCmPerHr != null ? { rateCmPerHr } : {}),
        waterway: typeof s?.water === 'string' ? s.water : undefined,
        riverKm: s?.positionKm ?? undefined,
        provider: s?.dataProviderName ?? 'SHMÚ',
        url: 'https://www.shmu.sk/en/?page=1&id=hydro_vod_all',
      },
    });

    if (id === '5140-sk') {
      main = {
        stageCm: cm,
        stageM: +(cm / 100).toFixed(2),
        trend,
        warnCm: warnCm ?? 650,
        alarmCm: alarmCm ?? 750,
        emergencyCm: emergencyCm ?? 850,
        floodDegree,
        ...(rateCmPerHr != null ? { rateCmPerHr } : {}),
        activeGauges: 0,
        t,
      };
    }
  }

  if (main) main.activeGauges = entities.length;
  return { entities, main };
}

export default defineAdapter({
  id: 'danube-gauges',
  intervalMs: 15 * 60e3,
  staleAfterMs: 2 * 3600e3,
  async poll(ctx) {
    const d = await ctx.json<any>(URL, { headers: { 'x-app-name': 'open-data-client' } });
    const rawStations: any[] = d?.payload?.stations ?? [];
    const { entities, main } = parseDanubeStations(rawStations, Date.now(), prevStageByStation);
    if (!entities.length) throw new Error('no Danube river gauge readings');

    for (const s of rawStations) {
      const id = String(s?.commonid ?? '');
      if (!KNOWN_IDS.has(id)) continue;
      const h = (Array.isArray(s?.data) ? s.data : []).find((x: any) => /height/i.test(String(x?.type ?? '')));
      const cm = Number(h?.value);
      const t = parsePegelDate(h?.sourceDate) ?? parsePegelDate(h?.requestDate);
      if (Number.isFinite(cm) && cm >= MIN_VALID_STAGE_CM && cm <= MAX_VALID_STAGE_CM && t != null) {
        recordStationSample(id, cm, t);
      }
    }

    if (main) ctx.env('river', { site: '5140-sk', ...main }, main.t);
    ctx.setEntities(entities);
  },
});
