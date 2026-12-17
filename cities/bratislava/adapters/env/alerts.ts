import { defineAdapter, plain, ts } from '../../../../server/src/core/adapter.ts';
import { CENTER, type CityEvent, type EventKind } from '../../../../shared/model.ts';

const FEED = 'https://feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-slovakia';
const BRATISLAVA_AREA = /bratislav|malacky|pezinok|senec|SK0?10\d/i;

const SEV: Record<string, 0 | 1 | 2 | 3> = {
  Extreme: 3,
  Severe: 2,
  Moderate: 1,
  Minor: 0,
};

/** In-bounds coordinates for Bratislava districts & neighbouring Bratislava Region gateways. */
const DISTRICT_COORDS: readonly [re: RegExp, lat: number, lon: number][] = [
  [/\bSK0?102\b|\bBratislava\s+II\b/i, 48.153, 17.155],
  [/\bSK0?103\b|\bBratislava\s+III\b/i, 48.185, 17.145],
  [/\bSK0?104\b|\bBratislava\s+IV\b/i, 48.185, 17.037],
  [/\bSK0?105\b|\bBratislava\s+V\b/i, 48.105, 17.115],
  [/\bSK0?106\b|\bMalacky\b/i, 48.232, 17.015],
  [/\bSK0?107\b|\bPezinok\b/i, 48.228, 17.175],
  [/\bSK0?108\b|\bSenec\b/i, 48.175, 17.255],
];

const MAX_LOOKAHEAD_MS = 48 * 3600e3;
const MAX_UNEXPIRED_AGE_MS = 24 * 3600e3;

function isTagBoundary(ch: string | undefined): boolean {
  return ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

function unwrapCdataAndAmp(s: string): string {
  const trimmed = s.trim();
  const unwrapped =
    trimmed.startsWith('<![CDATA[') && trimmed.endsWith(']]>') ? trimmed.slice(9, -3).trim() : trimmed;
  return unwrapped.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
}

/** Zero-backtracking linear XML tag value extractor (`indexOf` state scan, O(n) worst-case). */
export function fastXmlTag(xml: string, tag: string): string {
  const openNeedle = '<' + tag;
  const closeNeedle = '</' + tag + '>';
  let pos = 0;
  while (pos < xml.length) {
    const start = xml.indexOf(openNeedle, pos);
    if (start < 0) return '';
    const nextCh = xml[start + openNeedle.length];
    if (!isTagBoundary(nextCh)) {
      pos = start + openNeedle.length;
      continue;
    }
    const gt = xml.indexOf('>', start + openNeedle.length);
    if (gt < 0) return '';
    if (xml[gt - 1] === '/') return '';
    const end = xml.indexOf(closeNeedle, gt + 1);
    if (end < 0) return '';
    return unwrapCdataAndAmp(xml.slice(gt + 1, end));
  }
  return '';
}

/** Zero-backtracking extractor for all occurrences of `<tag>...</tag>` within a block. */
export function fastXmlTagAll(xml: string, tag: string): string[] {
  const out: string[] = [];
  const openNeedle = '<' + tag;
  const closeNeedle = '</' + tag + '>';
  let pos = 0;
  while (pos < xml.length) {
    const start = xml.indexOf(openNeedle, pos);
    if (start < 0) break;
    if (!isTagBoundary(xml[start + openNeedle.length])) {
      pos = start + openNeedle.length;
      continue;
    }
    const gt = xml.indexOf('>', start + openNeedle.length);
    if (gt < 0) break;
    if (xml[gt - 1] === '/') {
      pos = gt + 1;
      continue;
    }
    const end = xml.indexOf(closeNeedle, gt + 1);
    if (end < 0) break;
    out.push(unwrapCdataAndAmp(xml.slice(gt + 1, end)));
    pos = end + closeNeedle.length;
  }
  return out;
}

function resolveDistrictCoords(area: string, codes: string): { lat: number; lon: number } {
  const combined = `${area} ${codes}`;
  for (const [re, lat, lon] of DISTRICT_COORDS) {
    if (re.test(combined)) return { lat, lon };
  }
  return { lat: CENTER.lat, lon: CENTER.lon };
}

function classifyAlertKind(eventText: string): EventKind {
  if (/thunder|lightning|búrk/i.test(eventText)) return 'lightning';
  if (/flood|rain|hydro|povod|dážď|dažď/i.test(eventText)) return 'flood';
  return 'weather-alert';
}

/** Parse Meteoalarm Slovakia Atom/CAP 1.2 entries relevant to Bratislava using zero-backtracking linear scanning. */
export function parseMeteoalarm(xml: string, now = Date.now()): CityEvent[] {
  const byKey = new Map<string, { ev: CityEvent; isEnglish: boolean }>();
  const seenSemantic = new Set<string>();

  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf('<entry', cursor);
    if (start < 0) break;
    if (!isTagBoundary(xml[start + 6])) {
      cursor = start + 6;
      continue;
    }
    const openEnd = xml.indexOf('>', start + 6);
    if (openEnd < 0) break;
    if (xml[openEnd - 1] === '/') {
      cursor = openEnd + 1;
      continue;
    }
    const closeIdx = xml.indexOf('</entry>', openEnd + 1);
    if (closeIdx < 0) break;
    const x = xml.slice(openEnd + 1, closeIdx);
    cursor = closeIdx + 8;

    // Short-circuit non-Bratislava national districts (~95% of entries) before parsing remaining CAP tags
    const areaRaw = fastXmlTag(x, 'cap:areaDesc');
    const codes = fastXmlTagAll(x, 'value').join(' ');
    if (!BRATISLAVA_AREA.test(areaRaw) && !BRATISLAVA_AREA.test(codes)) continue;

    const status = fastXmlTag(x, 'cap:status');
    const msgType = fastXmlTag(x, 'cap:message_type');
    if ((status && status !== 'Actual') || msgType === 'Cancel') continue;

    const end = ts(fastXmlTag(x, 'cap:expires'));
    if (end != null && end <= now) continue;

    const onset = ts(fastXmlTag(x, 'cap:onset'));
    const effective = ts(fastXmlTag(x, 'cap:effective'));
    const startTs = onset ?? effective;
    if (startTs != null && startTs - now > MAX_LOOKAHEAD_MS) continue;

    const sent = ts(fastXmlTag(x, 'cap:sent')) ?? ts(fastXmlTag(x, 'updated')) ?? now;
    if (end == null && now - sent > MAX_UNEXPIRED_AGE_MS) continue;

    const area = plain(areaRaw, 120);
    const event = plain(fastXmlTag(x, 'cap:event') || fastXmlTag(x, 'title'), 120);
    if (!event) continue;

    const severity = SEV[fastXmlTag(x, 'cap:severity')] ?? 1;
    const certainty = fastXmlTag(x, 'cap:certainty');
    const urgency = fastXmlTag(x, 'cap:urgency');
    const rawId = fastXmlTag(x, 'id');
    const capIdentifier = fastXmlTag(x, 'cap:identifier');

    // Canonicalize bilingual Meteoalarm entries (index_info=0 SK vs index_info=1 EN share cap:identifier)
    const baseCapKey = capIdentifier || rawId.replace(/[?&]index_info=\d+/g, '');
    const areaKey = (area || codes || 'Bratislava').toLowerCase();
    const primaryKey = baseCapKey ? `${baseCapKey}|${areaKey}` : `${event.toLowerCase()}|${areaKey}|${startTs ?? ''}`;
    const isEnglish = /index_info=1\b/.test(rawId) || /\bwarning\b/i.test(event);

    const existing = byKey.get(primaryKey);
    if (existing && (existing.isEnglish || !isEnglish)) continue;

    const emmaCode = codes.split(/\s+/).find((c) => /^SK0?10\d$/i.test(c));
    const coords = resolveDistrictCoords(area, codes);
    const active = startTs == null || startTs <= now;
    const cleanIdSource = baseCapKey || rawId || `${event}:${area}:${startTs ?? sent}`;
    const safeId = cleanIdSource.replace(/^https?:\/\/[^/]+\//, '').replace(/[^a-zA-Z0-9:._-]/g, '').slice(-80);

    const cityEv: CityEvent = {
      id: 'meteoalarm-sk:' + safeId,
      kind: classifyAlertKind(event),
      source: 'meteoalarm-sk',
      title: `${event} (${area || 'Bratislava'})`,
      detail: `Issued by SHMÚ via Meteoalarm.${urgency ? ` Urgency: ${urgency}.` : ''}${!active ? ' Upcoming onset.' : ''}`,
      lat: coords.lat,
      lon: coords.lon,
      place: area || 'Bratislava',
      t: sent,
      start: startTs,
      end,
      severity,
      basis: certainty === 'Observed' ? 'observed' : 'estimated',
      url: 'https://www.shmu.sk/en/?page=987',
      expires: end ?? now + 12 * 3600e3,
      props: {
        event,
        urgency,
        certainty,
        active,
        ...(emmaCode ? { emmaId: emmaCode.toUpperCase() } : {}),
        office: 'SHMÚ',
      },
    };

    byKey.set(primaryKey, { ev: cityEv, isEnglish });
  }

  const out: CityEvent[] = [];
  for (const { ev } of byKey.values()) {
    const semKey = `${ev.props.event}|${ev.place}|${ev.start ?? ''}|${ev.end ?? ''}`;
    if (seenSemantic.has(semKey)) continue;
    seenSemantic.add(semKey);
    out.push(ev);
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
