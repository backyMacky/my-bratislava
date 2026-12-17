import { bearing, distM } from '../../server/src/core/adapter.ts';
import type { CityEvent, Entity } from '../../shared/model.ts';
import type { Ctx, Rule } from '../../server/src/intel/engine.ts';

const BTS = { lat: 48.1702, lon: 17.2127, name: 'M. R. Štefánik Airport' };
const VIE = { lat: 48.1103, lon: 16.5697, name: 'Vienna Airport' };
const OLD_TOWN = { lat: 48.1438, lon: 17.1082 };
const DANUBE_BA = { lat: 48.13971, lon: 17.10819 };
const PETRZALKA = { lat: 48.1215, lon: 17.1095 };

const NEAR_M = 10000;
const HOLD = 45 * 60e3;
export const MAX_STANDING = 256;

const COMPASS = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'] as const;
const ORDINARY = /^(A31|A32|A20N|A21N|A19N|B73|B738|B739|B3[789]M|E17|E19|E75|E90|E95|CRJ|DH8D|AT7)/;
const WIDE_OR_HEAVY = /^(A38|B74|A34|MD11|A225|A124|B77|A35|B78)/;

const standing = new Map<string, string>();
const step = (n: number, by: number) => Math.round(n / by) * by;

/** Emit only when quantized signature changes; bounded to MAX_STANDING keys via LRU eviction. */
export function whenChanged(id: string, sig: string, emit: () => void): void {
  if (standing.get(id) === sig) {
    // Refresh key to LRU tail without re-emitting
    standing.delete(id);
    standing.set(id, sig);
    return;
  }
  if (standing.has(id)) {
    standing.delete(id);
  } else if (standing.size >= MAX_STANDING) {
    const oldest = standing.keys().next().value;
    if (oldest !== undefined) standing.delete(oldest);
  }
  standing.set(id, sig);
  emit();
}

export function resetStandingLines(): void {
  standing.clear();
}

export function getStandingSize(): number {
  return standing.size;
}

const compass = (deg: number) => COMPASS[Math.round((((deg % 360) + 360) % 360) / 45) % 8];

const craft = (a: Entity) => {
  const name = String(a.props.typeName ?? a.props.type ?? 'aircraft');
  return `${/^[AEIOU]/.test(name) ? 'An' : 'A'} ${name}${a.props.from ? ` from ${a.props.from}` : ''}`;
};

/** Extract a numeric reading by label pattern from an entity's props.readings array. */
function findReading(e: Entity | undefined, pattern: RegExp): number | undefined {
  const list = e?.props?.readings;
  if (!Array.isArray(list)) return undefined;
  for (const r of list) {
    if (r && pattern.test(String(r.name ?? '')) && typeof r.value === 'number' && Number.isFinite(r.value)) {
      return r.value;
    }
  }
  return undefined;
}

const isCoreZone = (lat: number, lon: number) =>
  lat >= 48.138 && lat <= 48.158 && lon >= 17.1 && lon <= 17.136;

const isPetrzalkaZone = (lat: number, lon: number) =>
  lat >= 48.09 && lat < 48.137 && lon >= 17.085 && lon <= 17.145;

export const RULES: Rule[] = [
  {
    id: 'aircraft',
    run(c) {
      // Single-pass O(N) scan across all aircraft entities (replaces dual pass + intermediate filters)
      type Hit = { a: Entity; bts: number; vie: number; big: boolean; minDist: number };
      let near1: Hit | undefined;
      let near2: Hit | undefined;
      let extraCount = 0;
      let closestExtra: Hit | undefined;
      const extraEvidence: Entity[] = [];
      const btsEvidence: Entity[] = [];
      const lowBtsOps: Entity[] = [];
      let btsCount = 0;

      for (const a of c.entities('aircraft')) {
        const bts = distM(a.lat, a.lon, BTS.lat, BTS.lon);
        if (bts < 45000) {
          btsCount++;
          if (btsEvidence.length < 3) btsEvidence.push(a);
          if (a.props.onGround !== true && Number(a.alt ?? 9999) < 900 && bts < 18000 && lowBtsOps.length < 4) {
            lowBtsOps.push(a);
          }
        }

        const ty = String(a.props.type ?? '');
        if (!ty || a.props.onGround === true || Number(a.alt) > 3500) continue;
        const vie = distM(a.lat, a.lon, VIE.lat, VIE.lon);
        if (bts > 45000 && vie > 45000) continue;

        const vr = Number(a.props.vr ?? 0);
        const big = WIDE_OR_HEAVY.test(ty);
        const odd = !big && !ORDINARY.test(ty);
        if (!(big || odd) || vr > 1.5) continue;

        const minDist = Math.min(bts, vie);
        const hit: Hit = { a, bts, vie, big, minDist };
        const isNear = bts <= NEAR_M || vie <= NEAR_M;

        if (isNear) {
          if (!near1 || minDist < near1.minDist) {
            if (near2) {
              extraCount++;
              if (!closestExtra || near2.minDist < closestExtra.minDist) closestExtra = near2;
              if (extraEvidence.length < 5) extraEvidence.push(near2.a);
            }
            near2 = near1;
            near1 = hit;
          } else if (!near2 || minDist < near2.minDist) {
            if (near2) {
              extraCount++;
              if (!closestExtra || near2.minDist < closestExtra.minDist) closestExtra = near2;
              if (extraEvidence.length < 5) extraEvidence.push(near2.a);
            }
            near2 = hit;
          } else {
            extraCount++;
            if (!closestExtra || minDist < closestExtra.minDist) closestExtra = hit;
            if (extraEvidence.length < 5) extraEvidence.push(a);
          }
        } else {
          extraCount++;
          if (!closestExtra || minDist < closestExtra.minDist) closestExtra = hit;
          if (extraEvidence.length < 5) extraEvidence.push(a);
        }
      }

      for (const h of [near1, near2]) {
        if (!h) continue;
        const place = h.bts <= NEAR_M && h.bts <= h.vie ? BTS : VIE;
        c.emit({
          id: 'rare:' + h.a.id,
          kind: 'air',
          text: `${craft(h.a)} is low near ${place.name}.`,
          certainty: 'observed',
          lat: h.a.lat,
          lon: h.a.lon,
          weight: h.big ? 0.75 : 0.5,
          evidence: [h.a],
        });
      }

      if (extraCount === 1 && closestExtra) {
        const useVie = closestExtra.vie < closestExtra.bts;
        const at = useVie ? VIE : BTS;
        const km = Math.max(1, Math.round((useVie ? closestExtra.vie : closestExtra.bts) / 1000));
        c.emit({
          id: 'rare:' + closestExtra.a.id,
          kind: 'air',
          text: `${craft(closestExtra.a)} is low ${km} km ${compass(bearing(at.lat, at.lon, closestExtra.a.lat, closestExtra.a.lon))} of ${at.name}.`,
          certainty: 'observed',
          lat: closestExtra.a.lat,
          lon: closestExtra.a.lon,
          weight: 0.4,
          evidence: [closestExtra.a],
        });
      } else if (extraCount > 1 && closestExtra) {
        const useVie = closestExtra.vie < closestExtra.bts;
        const at = useVie ? VIE : BTS;
        const km = Math.max(1, Math.round((useVie ? closestExtra.vie : closestExtra.bts) / 1000));
        const dir = compass(bearing(at.lat, at.lon, closestExtra.a.lat, closestExtra.a.lon));
        c.emit({
          id: 'air-out',
          kind: 'air',
          text: `${extraCount} aircraft are low around Bratislava, the closest ${km} km ${dir} of ${at.name}.`,
          certainty: 'observed',
          ...OLD_TOWN,
          weight: 0.33,
          evidence: extraEvidence,
        });
      }

      const r = c.env('runways');
      if (r?.arrivals?.length) {
        c.emit({
          id: 'rwy:' + (r.arrivals ?? []).join('/'),
          kind: 'air',
          text: `BTS traffic favors runway ${r.arrivals.join(' and ')}${r.departures?.length ? ` with departures on ${r.departures.join(' and ')}` : ''}.`,
          certainty: 'inferred',
          lat: BTS.lat,
          lon: BTS.lon,
          weight: 0.4,
          evidence: btsEvidence,
        });
      }

      // Cross-source BTS flight operations under strong gusts / crosswinds or low visibility
      const w = c.env('weather');
      if (lowBtsOps.length > 0 && w) {
        const gustKmh = Math.round(Number(w.gustMps ?? 0) * 3.6);
        const visibilityM = w.visibilityM != null ? Number(w.visibilityM) : undefined;
        const foggy =
          (visibilityM !== undefined && Number.isFinite(visibilityM) && visibilityM < 3500) ||
          w.wx === 'fog' ||
          /\b(fog|mist|hmla)\b/i.test(String(w.text ?? ''));
        if (gustKmh >= 45 || foggy) {
          const cond = gustKmh >= 45 && foggy
            ? `${gustKmh} km/h gusts and reduced visibility`
            : gustKmh >= 45
              ? `${gustKmh} km/h gusts`
              : `reduced visibility${visibilityM !== undefined && Number.isFinite(visibilityM) ? ` (${(visibilityM / 1000).toFixed(1)} km)` : ''}`;
          const rwyNote = r?.arrivals?.length ? ` on runway ${r.arrivals.join('/')}` : '';
          c.emit({
            id: 'bts-wx-ops',
            kind: 'air',
            text: `${lowBtsOps.length} low-altitude aircraft operating near ${BTS.name}${rwyNote} during ${cond}.`,
            certainty: 'correlation',
            lat: BTS.lat,
            lon: BTS.lon,
            weight: 0.68,
            evidence: lowBtsOps,
            sources: ['weather-now'],
          });
        }
      }

      const b = c.baseline?.('btsAir', btsCount);
      if (b && b.n > 120 && btsCount >= 12 && btsCount > b.mean + 2.2 * b.sd) {
        c.emit({
          id: 'bts-busy',
          kind: 'air',
          text: `${btsCount} aircraft within 45 km of ${BTS.name}, busier than recent hours.`,
          certainty: 'observed',
          lat: BTS.lat,
          lon: BTS.lon,
          weight: 0.48,
          evidence: btsEvidence,
        });
      }
    },
  },
  {
    id: 'weather',
    run(c) {
      const w = c.env('weather');
      if (!w) return;
      if ((w.gustMps ?? 0) > 13.9) {
        c.emit({
          id: 'wind',
          kind: 'weather',
          text: `Strong gusts to ${Math.round(w.gustMps! * 3.6)} km/h over Bratislava.`,
          certainty: 'observed',
          ...OLD_TOWN,
          weight: 0.55,
          sources: ['weather-now'],
        });
      }
      if (w.tempC != null && w.tempC > 33) {
        c.emit({
          id: 'heat',
          kind: 'weather',
          text: `${Math.round(w.tempC)} °C over Bratislava Old Town.`,
          certainty: 'observed',
          ...OLD_TOWN,
          weight: 0.45,
          sources: ['weather-now'],
        });
      } else if (w.tempC != null && w.tempC <= -8) {
        c.emit({
          id: 'freeze',
          kind: 'weather',
          text: `Deep freeze of ${Math.round(w.tempC)} °C across Bratislava.`,
          certainty: 'observed',
          ...OLD_TOWN,
          weight: 0.48,
          sources: ['weather-now'],
        });
      }
    },
  },
  {
    id: 'danube',
    run(c) {
      const r = c.env('river');
      if (r?.stageCm == null) return;
      const g = c.entities('gauge').find((e) => e.id === 'danube-gauges:5140-sk');
      const cm = Number(r.stageCm);
      if (!Number.isFinite(cm)) return;
      const warn = Number(r.warnCm ?? 650);
      const alarm = Number(r.alarmCm ?? 750);
      const bucket = step(cm, 10);
      if (cm >= alarm) {
        whenChanged('danube-stage', `alarm:${bucket}`, () =>
          c.emit({
            id: 'danube-alarm',
            kind: 'harbor',
            text: `The Danube at Bratislava is at ${Math.round(cm)} cm (2nd degree flood level, ${r.trend ?? 'observed'}).`,
            certainty: 'observed',
            ...DANUBE_BA,
            weight: 0.8,
            evidence: g ? [g] : [],
            sources: ['danube-gauges'],
            expires: c.now + HOLD,
          }),
        );
      } else if (cm >= warn) {
        whenChanged('danube-stage', `warn:${bucket}`, () =>
          c.emit({
            id: 'danube-warn',
            kind: 'harbor',
            text: `The Danube at Bratislava is high at ${Math.round(cm)} cm (1st degree flood level, ${r.trend ?? 'observed'}).`,
            certainty: 'observed',
            ...DANUBE_BA,
            weight: 0.65,
            evidence: g ? [g] : [],
            sources: ['danube-gauges'],
            expires: c.now + HOLD,
          }),
        );
      } else {
        whenChanged('danube-stage', `level:${bucket}:${r.trend ?? ''}`, () =>
          c.emit({
            id: 'danube-level',
            kind: 'harbor',
            text: `The Danube at Bratislava stands at ${Math.round(cm)} cm${r.trend ? ` and is ${r.trend}` : ''}.`,
            certainty: 'observed',
            ...DANUBE_BA,
            weight: 0.35,
            evidence: g ? [g] : [],
            sources: ['danube-gauges'],
            expires: c.now + HOLD,
          }),
        );
      }
    },
  },
  {
    id: 'danube-hydrology',
    run(c) {
      // Single-pass O(N) scan over gauges and Danube vessels for hydrological + rain/ALADIN + river-traffic correlations
      const r = c.env('river');
      const w = c.env('weather');
      let baGauge: Entity | undefined;
      let devinGauge: Entity | undefined;
      let maxAladinRainMm = 0;
      let rainyAladin: Entity | undefined;
      const movingVessels: Entity[] = [];

      for (const e of c.entities('gauge', 'vessel')) {
        if (e.kind === 'gauge') {
          if (e.id === 'danube-gauges:5140-sk') baGauge = e;
          else if (e.id === 'danube-gauges:5127-sk') devinGauge = e;
          else if (e.source === 'shmu-aladin') {
            const rain = findReading(e, /^Rain/i) ?? 0;
            if (rain > maxAladinRainMm) {
              maxAladinRainMm = rain;
              rainyAladin = e;
            }
          }
        } else if (e.kind === 'vessel' && (e.speed ?? 0) > 0.5) {
          if (movingVessels.length < 4) movingVessels.push(e);
        }
      }

      const stageCm = r?.stageCm != null ? Number(r.stageCm) : findReading(baGauge, /^Water level/i);
      const devinCm = findReading(devinGauge, /^Water level/i);
      const baRising = r?.trend === 'rising' || baGauge?.props?.trend === 'rising';
      const devinRising = devinGauge?.props?.trend === 'rising';
      const wxRain = Number(w?.precipMmH ?? 0);
      const rainMm = Math.max(wxRain, maxAladinRainMm);

      if ((baRising || devinRising) && rainMm >= 1.5 && stageCm != null && Number.isFinite(stageCm)) {
        const sig = `${step(stageCm, 10)}:${step(rainMm, 1)}:${devinRising ? 'd' : 'b'}`;
        const ev: Entity[] = [baGauge, devinGauge, rainyAladin].filter((x): x is Entity => Boolean(x));
        const srcs = ['danube-gauges', ...(maxAladinRainMm >= 1.5 ? ['shmu-aladin'] : []), ...(wxRain >= 1.5 ? ['weather-now'] : [])];
        whenChanged('danube-rain-surge', sig, () =>
          c.emit({
            id: 'danube-rain-surge',
            kind: 'harbor',
            text: `Rising Danube water (${Math.round(stageCm)} cm at Bratislava${devinCm != null && devinRising ? `, ${Math.round(devinCm)} cm rising at Devín Gate` : ''}) coincides with ${rainMm.toFixed(1)} mm/h rainfall.`,
            certainty: 'correlation',
            ...(devinRising && devinGauge ? { lat: devinGauge.lat, lon: devinGauge.lon } : DANUBE_BA),
            weight: stageCm >= 550 ? 0.78 : 0.58,
            evidence: ev,
            sources: srcs,
            expires: c.now + HOLD,
          }),
        );
      }

      if (stageCm != null && stageCm >= 500 && movingVessels.length > 0) {
        const sig = `${step(stageCm, 20)}:${movingVessels.length}`;
        whenChanged('danube-highwater-vessels', sig, () =>
          c.emit({
            id: 'danube-highwater-vessels',
            kind: 'harbor',
            text: `${movingVessels.length} ${movingVessels.length === 1 ? 'vessel is' : 'vessels are'} underway on the Danube while river stage is elevated at ${Math.round(stageCm)} cm.`,
            certainty: 'correlation',
            lat: movingVessels[0].lat,
            lon: movingVessels[0].lon,
            weight: 0.62,
            evidence: [...(baGauge ? [baGauge] : []), ...movingVessels],
            sources: ['danube-gauges'],
            expires: c.now + HOLD,
          }),
        );
      }
    },
  },
  {
    id: 'air-quality',
    run(c) {
      const a = c.env('bratislavaAir');
      if (!a || a.eaqi == null) return;
      const eaqi = Number(a.eaqi);
      if (!Number.isFinite(eaqi) || eaqi <= 40) return;

      const pm25 = a.pm25 != null && Number.isFinite(Number(a.pm25)) ? Number(a.pm25) : undefined;
      const bucket = step(eaqi, 10);
      whenChanged('air-quality', String(bucket), () =>
        c.emit({
          id: 'air-quality',
          kind: 'weather',
          text: `Air quality over Bratislava is ${String(a.band ?? 'elevated').toLowerCase()} (EAQI ${Math.round(eaqi)}${pm25 != null ? `, PM2.5 ${pm25.toFixed(1)} µg/m³` : ''}).`,
          certainty: 'observed',
          ...OLD_TOWN,
          weight: eaqi > 60 ? 0.6 : 0.4,
          sources: ['bratislava-air-quality'],
          expires: c.now + HOLD,
        }),
      );

      // Carpathian basin winter thermal inversion: cold air + stagnant wind + trapped CAMS particulates
      const w = c.env('weather');
      let tempC = w?.tempC != null ? Number(w.tempC) : undefined;
      let windMps = w?.windMps != null ? Number(w.windMps) : undefined;
      let windSource = 'weather-now';

      if (tempC === undefined || windMps === undefined) {
        const aladin = c.entities('gauge').find((e) => e.source === 'shmu-aladin');
        if (aladin) {
          if (tempC === undefined) tempC = findReading(aladin, /^Temperature/i);
          if (windMps === undefined) windMps = findReading(aladin, /^Wind$/i);
          windSource = 'shmu-aladin';
        }
      }

      const gustMps = w?.gustMps != null ? Number(w.gustMps) : windMps;
      if (
        tempC !== undefined &&
        windMps !== undefined &&
        tempC <= 7 &&
        windMps <= 2.2 &&
        (gustMps ?? 0) <= 4.5 &&
        (eaqi >= 50 || (pm25 ?? 0) >= 25)
      ) {
        const invSig = `${step(eaqi, 10)}:${Math.round(tempC)}`;
        whenChanged('winter-inversion', invSig, () =>
          c.emit({
            id: 'winter-inversion',
            kind: 'weather',
            text: `Calm wind (${Math.round(windMps! * 3.6)} km/h) at ${Math.round(tempC!)} °C coincides with elevated particulates (EAQI ${Math.round(eaqi)}${pm25 != null ? `, PM2.5 ${pm25.toFixed(1)} µg/m³` : ''}), consistent with a winter thermal inversion in the Bratislava basin.`,
            certainty: 'inferred',
            ...OLD_TOWN,
            weight: 0.72,
            sources: ['bratislava-air-quality', windSource],
            expires: c.now + HOLD,
          }),
        );
      }
    },
  },
  {
    id: 'shmu-alerts',
    run(c) {
      let topAlert: CityEvent | undefined;
      for (const e of c.events('weather-alert', 'flood', 'emergency-alert')) {
        if ((e.end && e.end <= c.now) || e.severity < 1) continue;
        if (!topAlert || e.severity > topAlert.severity) topAlert = e;
      }
      if (!topAlert) return;

      const w = c.env('weather');
      const r = c.env('river');
      const title = topAlert.title.replace(/\.$/, '');
      const gustKmh = Math.round(Number(w?.gustMps ?? 0) * 3.6);
      const stageCm = r?.stageCm != null ? Number(r.stageCm) : undefined;
      const rainMm = Number(w?.precipMmH ?? 0);

      let corrText: string | undefined;
      const extraSources: string[] = [];
      if (/wind|vietor/i.test(title) && gustKmh >= 40) {
        corrText = `${title} is active while Bratislava gusts reach ${gustKmh} km/h.`;
        extraSources.push('weather-now');
      } else if ((topAlert.kind === 'flood' || /flood|rain|povod|dážď|zrážk/i.test(title)) && ((stageCm ?? 0) >= 500 || rainMm >= 1.5)) {
        const hydroBit = (stageCm ?? 0) >= 500 ? `Danube stage at ${Math.round(stageCm!)} cm` : `${rainMm.toFixed(1)} mm/h rainfall`;
        corrText = `${title} coincides with ${hydroBit}.`;
        extraSources.push((stageCm ?? 0) >= 500 ? 'danube-gauges' : 'weather-now');
      }

      c.emit({
        id: 'alert:' + topAlert.id,
        kind: 'weather',
        text: corrText ?? `Active SHMÚ warning: ${title}.`,
        certainty: corrText ? 'correlation' : 'observed',
        lat: topAlert.lat ?? OLD_TOWN.lat,
        lon: topAlert.lon ?? OLD_TOWN.lon,
        weight: corrText ? 0.84 : topAlert.severity >= 2 ? 0.72 : 0.55,
        evidence: [topAlert],
        sources: extraSources,
      });
    },
  },
  {
    id: 'bikes',
    run(c) {
      // Single-pass O(N) scan over all Bratislava bikeshare docks (Slovnaft BAjk, WhiteBikes, nextbike)
      const docks = c.entities('bikeshare');
      if (docks.length < 20) return;

      let emptyCount = 0;
      const emptySample: Entity[] = [];
      const emptySources = new Set<string>();

      let coreBikes = 0;
      let coreCap = 0;
      let coreCount = 0;
      const coreSample: Entity[] = [];

      let petrBikes = 0;
      let petrCap = 0;
      let petrCount = 0;
      const petrSample: Entity[] = [];

      for (const e of docks) {
        const offline = e.props.status === 'Out of service';
        const bikes = Number(e.props.bikes) || 0;
        const cap = Math.max(bikes, Number(e.props.capacity) || 0);

        if (!offline && bikes === 0 && cap > 6) {
          emptyCount++;
          emptySources.add(e.source);
          if (emptySample.length < 5) emptySample.push(e);
        }

        if (!offline && cap > 0) {
          if (isCoreZone(e.lat, e.lon)) {
            coreBikes += bikes;
            coreCap += cap;
            coreCount++;
            if (coreSample.length < 3) coreSample.push(e);
          } else if (isPetrzalkaZone(e.lat, e.lon)) {
            petrBikes += bikes;
            petrCap += cap;
            petrCount++;
            if (petrSample.length < 3) petrSample.push(e);
          }
        }
      }

      if (emptyCount >= 8 && emptySample.length > 0) {
        const bucket = Math.floor(emptyCount / 5) * 5;
        const netLabel = emptySources.size === 1 && emptySources.has('slovnaft-bajk')
          ? 'Slovnaft BAjk stations'
          : 'Bratislava bikeshare stations';
        whenChanged('bikes-empty', String(bucket), () =>
          c.emit({
            id: 'bikes-empty',
            kind: 'streets',
            text: `${emptyCount} ${netLabel} currently have no bikes available.`,
            certainty: 'observed',
            lat: emptySample[0].lat,
            lon: emptySample[0].lon,
            weight: 0.35,
            evidence: emptySample,
            sources: [...emptySources],
            expires: c.now + HOLD,
          }),
        );
      }

      // Cross-Danube commuter imbalance: Staré Mesto & Nivy employment core vs Petržalka residential south bank
      if (coreCount >= 6 && petrCount >= 6 && coreCap >= 40 && petrCap >= 40) {
        const coreFill = coreBikes / coreCap;
        const petrFill = petrBikes / petrCap;
        const diff = coreFill - petrFill;
        if (Math.abs(diff) >= 0.28) {
          const corePct = Math.round(coreFill * 100);
          const petrPct = Math.round(petrFill * 100);
          const intoCore = diff > 0;
          const sig = `${intoCore ? 'in' : 'out'}:${step(Math.round(Math.abs(diff) * 100), 10)}`;
          whenChanged('bikes-commute-imbalance', sig, () =>
            c.emit({
              id: 'bikes-commute-imbalance',
              kind: 'streets',
              text: intoCore
                ? `Bikeshare docks in Staré Mesto & Nivy are ${corePct}% full while Petržalka stands sit at ${petrPct}%, pointing to inbound cross-Danube commuter flow.`
                : `Petržalka bikeshare docks are ${petrPct}% full against ${corePct}% in Staré Mesto & Nivy, pointing to outbound evening flow across the Danube bridges.`,
              certainty: 'inferred',
              ...(intoCore ? OLD_TOWN : PETRZALKA),
              weight: 0.56,
              evidence: [...coreSample, ...petrSample].slice(0, 6),
              expires: c.now + HOLD,
            }),
          );
        }
      }
    },
  },
  {
    id: 'cycling-corridors',
    run(c) {
      // Single-pass O(N) scan over automated Bratislava mobility counters, deriving evidence & sources strictly from counter entities
      let totalCyclists = 0;
      let counterCount = 0;
      let busiest: Entity | undefined;
      let busiestBikes = 0;
      const sample: Entity[] = [];

      for (const e of c.entities('sensor')) {
        if (e.source !== 'ba-mobility-counters') continue;
        counterCount++;
        const cyc = Number(e.props.cyclists24h ?? findReading(e, /^Cyclists/i) ?? 0);
        if (cyc > 0) {
          totalCyclists += cyc;
          if (sample.length < 4) sample.push(e);
          if (cyc > busiestBikes) {
            busiestBikes = cyc;
            busiest = e;
          }
        }
      }

      if (counterCount === 0 || totalCyclists < 1000 || !busiest) return;
      const b = c.baseline?.('baCyclists24h', totalCyclists);
      const aboveNorm = Boolean(b && b.n > 20 && totalCyclists > b.mean + 1.5 * b.sd);
      const busiestName = busiest.label.replace(/^Mobility counter\s*·\s*/, '');
      const evidence = [busiest, ...sample.filter((e) => e.id !== busiest!.id)].slice(0, 4);
      const sig = `${step(totalCyclists, 500)}:${aboveNorm ? 'hi' : 'norm'}`;

      whenChanged('cycling-corridors', sig, () =>
        c.emit({
          id: 'cycling-corridors',
          kind: 'streets',
          text: `Bratislava counters logged ${totalCyclists.toLocaleString('en-US')} cyclist passages over 24 hours across ${counterCount} corridors (busiest: ${busiestName} with ${busiestBikes.toLocaleString('en-US')})${aboveNorm ? ', above recent 24-hour norms' : ''}.`,
          certainty: 'observed',
          lat: busiest.lat,
          lon: busiest.lon,
          weight: aboveNorm ? 0.54 : 0.42,
          evidence,
          expires: c.now + HOLD,
        }),
      );
    },
  },
  {
    id: 'venue-mobility',
    run(c) {
      const events = c.events('sports', 'concert', 'theater', 'festival', 'market');
      if (!events.length) return;
      const bikes = c.entities('bikeshare');
      if (!bikes.length) return;

      for (const ev of events) {
        // Require explicit scheduled start timestamp inside the active or imminent (<=90 min) window;
        // undated cultural listings (ev.start == null) must never be reported as live events.
        if (ev.lat == null || ev.lon == null || ev.start == null) continue;
        const effectiveEnd = ev.end && ev.end > ev.start ? ev.end : ev.start + 3 * 3600e3;
        const isUnderWay = c.now >= ev.start && c.now <= effectiveEnd;
        const isStartingSoon = ev.start > c.now && ev.start - c.now <= 90 * 60e3;
        if (!isUnderWay && !isStartingSoon) continue;

        let nearbyDocks = 0;
        let availableBikes = 0;
        const dockEvidence: Entity[] = [];

        for (const d of bikes) {
          if (d.props.status === 'Out of service') continue;
          if (distM(ev.lat, ev.lon, d.lat, d.lon) <= 750) {
            nearbyDocks++;
            availableBikes += Number(d.props.bikes) || 0;
            if (dockEvidence.length < 4) dockEvidence.push(d);
          }
        }

        if (nearbyDocks >= 3) {
          c.emit({
            id: 'venue-mob:' + ev.id,
            kind: 'culture',
            text: `${ev.title}${ev.place ? ` at ${ev.place}` : ''} has ${availableBikes} shared bikes across ${nearbyDocks} docks within 750 m.`,
            certainty: 'correlation',
            lat: ev.lat,
            lon: ev.lon,
            weight: ev.kind === 'sports' || ev.kind === 'festival' ? 0.64 : 0.46,
            evidence: [ev, ...dockEvidence],
          });
          break; // surface the most prominent active located venue correlation without spamming
        }
      }
    },
  },
];
