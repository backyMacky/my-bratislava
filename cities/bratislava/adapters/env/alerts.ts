import { defineAdapter, plain, ts, xmlAll, xmlText } from '../../../../server/src/core/adapter.ts';
import type { CityEvent } from '../../../../shared/model.ts';
import { CENTER } from '../../../../shared/model.ts';

const FEED = 'https://feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-slovakia';
const BRATISLAVA_AREA = /bratislav|malacky|pezinok|senec|SK0?10\d/i;

const SEV: Record<string, 0 | 1 | 2 | 3> = {
  Extreme: 3,
  Severe: 2,
  Moderate: 1,
  Minor: 0,
};

/** Parse Meteoalarm Slovakia Atom/CAP 1.2 entries relevant to Bratislava. */
export function parseMeteoalarm(xml: string, now = Date.now()): CityEvent[] {
  const out: CityEvent[] = [];
  const seen = new Set<string>();
  for (const { inner: x } of xmlAll(xml, 'entry')) {
    const status = xmlText(x, 'cap:status');
    const msgType = xmlText(x, 'cap:message_type');
    if ((status && status !== 'Actual') || msgType === 'Cancel') continue;

    const area = plain(xmlText(x, 'cap:areaDesc'), 120);
    const code = xmlText(x, 'value');
    if (!BRATISLAVA_AREA.test(area) && !BRATISLAVA_AREA.test(code)) continue;

    const end = ts(xmlText(x, 'cap:expires'));
    if (end && end < now) continue;

    const event = plain(xmlText(x, 'cap:event') || xmlText(x, 'title'), 120);
    if (!event) continue;
    const start = ts(xmlText(x, 'cap:onset')) ?? ts(xmlText(x, 'cap:effective'));
    const sent = ts(xmlText(x, 'cap:sent')) ?? ts(xmlText(x, 'updated')) ?? now;
    const severity = SEV[xmlText(x, 'cap:severity')] ?? 1;
    const certainty = xmlText(x, 'cap:certainty');
    const urgency = xmlText(x, 'cap:urgency');
    const id = xmlText(x, 'id') || `${event}:${area}:${start ?? sent}`;
    const dedup = `${event}|${area}|${start ?? ''}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);

    out.push({
      id: 'meteoalarm-sk:' + id.replace(/[^a-zA-Z0-9:_-]/g, '').slice(-80),
      kind: /flood|rain/i.test(event) ? 'flood' : 'weather-alert',
      source: 'meteoalarm-sk',
      title: `${event} (${area || 'Bratislava'})`,
      detail: `Issued by SHMÚ via Meteoalarm.${urgency ? ` Urgency: ${urgency}.` : ''}`,
      lat: CENTER.lat,
      lon: CENTER.lon,
      place: area || 'Bratislava',
      t: sent,
      start,
      end,
      severity,
      basis: certainty === 'Observed' ? 'observed' : 'estimated',
      url: 'https://www.shmu.sk/en/?page=987',
      expires: end ?? now + 12 * 3600e3,
      props: { event, urgency, certainty, office: 'SHMÚ' },
    });
  }
  return out;
}

/** Active SHMÚ weather warnings for Bratislava from Meteoalarm Slovakia (CAP 1.2 Atom). */
export default defineAdapter({
  id: 'meteoalarm-sk',
  intervalMs: 15 * 60e3,
  staleAfterMs: 60 * 60e3,
  async poll(ctx) {
    const xml = await ctx.text(FEED);
    ctx.setEvents(parseMeteoalarm(xml));
  },
});
