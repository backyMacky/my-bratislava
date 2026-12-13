import { bearing, distM } from '../../server/src/core/adapter.ts';
import type { Entity } from '../../shared/model.ts';
import type { Ctx, Rule } from '../../server/src/intel/engine.ts';

const BTS = { lat: 48.1702, lon: 17.2127, name: 'M. R. Štefánik Airport' };
const VIE = { lat: 48.1103, lon: 16.5697, name: 'Vienna Airport' };
const OLD_TOWN = { lat: 48.1438, lon: 17.1082 };
const DANUBE_BA = { lat: 48.13971, lon: 17.10819 };
const NEAR_M = 10000;
const COMPASS = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'] as const;
const ORDINARY = /^(A31|A32|A20N|A21N|A19N|B73|B738|B739|B3[789]M|E17|E19|E75|E90|E95|CRJ|DH8D|AT7)/;
const HOLD = 45 * 60e3;
const standing = new Map<string, string>();
const step = (n: number, by: number) => Math.round(n / by) * by;

function whenChanged(id: string, sig: string, emit: () => void) {
  if (standing.get(id) === sig) return;
  standing.set(id, sig);
  emit();
}
export function resetStandingLines() { standing.clear(); }

const compass = (deg: number) => COMPASS[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
const craft = (a: Entity) => {
  const name = String(a.props.typeName ?? a.props.type ?? 'aircraft');
  return `${/^[AEIOU]/.test(name) ? 'An' : 'A'} ${name}${a.props.from ? ` from ${a.props.from}` : ''}`;
};

export const RULES: Rule[] = [
  {
    id: 'aircraft',
    run(c) {
      const hits: { a: Entity; bts: number; vie: number; big: boolean }[] = [];
      for (const a of c.entities('aircraft')) {
        const ty = String(a.props.type ?? '');
        const bts = distM(a.lat, a.lon, BTS.lat, BTS.lon);
        const vie = distM(a.lat, a.lon, VIE.lat, VIE.lon);
        const vr = Number(a.props.vr ?? 0);
        if (!ty || (bts > 45000 && vie > 45000) || a.props.onGround === true || Number(a.alt) > 3500) continue;
        const big = /^(A38|B74|A34|MD11|A225|A124|B77|A35|B78)/.test(ty);
        const odd = !big && !ORDINARY.test(ty);
        if (!(big || odd) || vr > 1.5) continue;
        hits.push({ a, bts, vie, big });
      }
      const nearOf = (h: (typeof hits)[number]) => (h.bts <= NEAR_M && h.bts <= h.vie ? BTS : h.vie <= NEAR_M ? VIE : null);
      const near = hits.filter((h) => nearOf(h)).sort((a, b) => Math.min(a.bts, a.vie) - Math.min(b.bts, b.vie));
      const shown = near.slice(0, 2);
      const extra = [...near.slice(2), ...hits.filter((h) => !nearOf(h))];
      for (const h of shown) {
        const place = nearOf(h)!;
        c.emit({ id: 'rare:' + h.a.id, kind: 'air', text: `${craft(h.a)} is low near ${place.name}.`, certainty: 'observed', lat: h.a.lat, lon: h.a.lon, weight: h.big ? 0.75 : 0.5, evidence: [h.a] });
      }
      if (extra.length === 1) {
        const h = extra[0], useVie = h.vie < h.bts, at = useVie ? VIE : BTS, km = Math.max(1, Math.round((useVie ? h.vie : h.bts) / 1000));
        c.emit({ id: 'rare:' + h.a.id, kind: 'air', text: `${craft(h.a)} is low ${km} km ${compass(bearing(at.lat, at.lon, h.a.lat, h.a.lon))} of ${at.name}.`, certainty: 'observed', lat: h.a.lat, lon: h.a.lon, weight: 0.4, evidence: [h.a] });
      } else if (extra.length > 1) {
        const closest = extra.reduce((p, h) => (Math.min(h.bts, h.vie) < Math.min(p.bts, p.vie) ? h : p));
        const useVie = closest.vie < closest.bts, at = useVie ? VIE : BTS, km = Math.max(1, Math.round((useVie ? closest.vie : closest.bts) / 1000));
        const dir = compass(bearing(at.lat, at.lon, closest.a.lat, closest.a.lon));
        c.emit({ id: 'air-out', kind: 'air', text: `${extra.length} aircraft are low around Bratislava, the closest ${km} km ${dir} of ${at.name}.`, certainty: 'observed', ...OLD_TOWN, weight: 0.33, evidence: extra.slice(0, 5).map((h) => h.a) });
      }
      const air = c.entities('aircraft').filter((a) => distM(a.lat, a.lon, BTS.lat, BTS.lon) < 45000);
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
          evidence: air.slice(0, 3),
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
        c.emit({ id: 'wind', kind: 'weather', text: `Strong gusts to ${Math.round(w.gustMps! * 3.6)} km/h over Bratislava.`, certainty: 'observed', ...OLD_TOWN, weight: 0.55, sources: ['weather-now'] });
      }
      if (w.tempC != null && w.tempC > 33) {
        c.emit({ id: 'heat', kind: 'weather', text: `${Math.round(w.tempC)} °C over Bratislava Old Town.`, certainty: 'observed', ...OLD_TOWN, weight: 0.45, sources: ['weather-now'] });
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
      const warn = Number(r.warnCm ?? 650);
      const alarm = Number(r.alarmCm ?? 750);
      const bucket = step(cm, 10);
      if (cm >= alarm) {
        whenChanged('danube-alarm', String(bucket), () =>
          c.emit({ id: 'danube-alarm', kind: 'harbor', text: `The Danube at Bratislava is at ${Math.round(cm)} cm (2nd degree flood level, ${r.trend ?? 'observed'}).`, certainty: 'observed', ...DANUBE_BA, weight: 0.8, evidence: g ? [g] : [], sources: ['danube-gauges'], expires: c.now + HOLD }),
        );
      } else if (cm >= warn) {
        whenChanged('danube-warn', String(bucket), () =>
          c.emit({ id: 'danube-warn', kind: 'harbor', text: `The Danube at Bratislava is high at ${Math.round(cm)} cm (1st degree flood level, ${r.trend ?? 'observed'}).`, certainty: 'observed', ...DANUBE_BA, weight: 0.65, evidence: g ? [g] : [], sources: ['danube-gauges'], expires: c.now + HOLD }),
        );
      } else {
        whenChanged('danube-level', `${bucket}:${r.trend ?? ''}`, () =>
          c.emit({ id: 'danube-level', kind: 'harbor', text: `The Danube at Bratislava stands at ${Math.round(cm)} cm${r.trend ? ` and is ${r.trend}` : ''}.`, certainty: 'observed', ...DANUBE_BA, weight: 0.35, evidence: g ? [g] : [], sources: ['danube-gauges'], expires: c.now + HOLD }),
        );
      }
    },
  },
  {
    id: 'air-quality',
    run(c) {
      const a = c.env('bratislavaAir');
      if (!a || a.eaqi == null || Number(a.eaqi) <= 40) return;
      const bucket = step(Number(a.eaqi), 10);
      whenChanged('air-quality', String(bucket), () =>
        c.emit({
          id: 'air-quality',
          kind: 'weather',
          text: `Air quality over Bratislava is ${String(a.band ?? 'elevated').toLowerCase()} (EAQI ${Math.round(Number(a.eaqi))}${a.pm25 != null ? `, PM2.5 ${Number(a.pm25).toFixed(1)} µg/m³` : ''}).`,
          certainty: 'observed',
          ...OLD_TOWN,
          weight: Number(a.eaqi) > 60 ? 0.6 : 0.4,
          sources: ['bratislava-air-quality'],
          expires: c.now + HOLD,
        }),
      );
    },
  },
  {
    id: 'bikes',
    run(c) {
      const b = c.entities('bikeshare');
      if (b.length < 20) return;
      const empty = b.filter((e) => e.props.bikes === 0 && Number(e.props.capacity) > 6);
      if (empty.length < 8) return;
      const bucket = Math.floor(empty.length / 5) * 5;
      whenChanged('bikes-empty', String(bucket), () =>
        c.emit({ id: 'bikes-empty', kind: 'streets', text: `${empty.length} Slovnaft BAjk stations currently have no bikes available.`, certainty: 'observed', lat: empty[0].lat, lon: empty[0].lon, weight: 0.35, evidence: empty.slice(0, 5), sources: ['slovnaft-bajk'], expires: c.now + HOLD }),
      );
    },
  },
];
