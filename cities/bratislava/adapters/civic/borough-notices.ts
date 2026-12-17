import { defineAdapter, plain, redact, ts, xmlAll, xmlText } from '../../../../server/src/core/adapter.ts';
import { inBounds, type CityEvent, type EventKind } from '../../../../shared/model.ts';
import { canonicalNewsUrl, decodeXmlEntities, SKIP } from '../culture/news.ts';

/**
 * Live official civic announcements, council sessions, environmental tree/planning notices,
 * public service schedules, and neighbourhood events from 6 Bratislava municipal borough
 * offices (Miestne úrady) via their public RSS feeds (no API key).
 */
export interface BoroughFeed {
  slug: string;
  borough: string;
  office: string;
  url: string;
  lat: number;
  lon: number;
}

export const BOROUGH_FEEDS: readonly BoroughFeed[] = [
  {
    slug: 'stare-mesto',
    borough: 'Staré Mesto',
    office: 'Miestny úrad Bratislava-Staré Mesto',
    url: 'https://www.staremesto.sk/rss',
    lat: 48.1414,
    lon: 17.1117,
  },
  {
    slug: 'petrzalka',
    borough: 'Petržalka',
    office: 'Miestny úrad Bratislava-Petržalka',
    url: 'https://www.petrzalka.sk/feed/',
    lat: 48.1131,
    lon: 17.1165,
  },
  {
    slug: 'nove-mesto',
    borough: 'Nové Mesto',
    office: 'Miestny úrad Bratislava-Nové Mesto',
    url: 'https://www.banm.sk/rss/',
    lat: 48.1695,
    lon: 17.1369,
  },
  {
    slug: 'karlova-ves',
    borough: 'Karlova Ves',
    office: 'Miestny úrad Bratislava-Karlova Ves',
    url: 'https://www.karlovaves.sk/feed/',
    lat: 48.1537,
    lon: 17.0531,
  },
  {
    slug: 'lamac',
    borough: 'Lamač',
    office: 'Miestny úrad Bratislava-Lamač',
    url: 'https://www.lamac.sk/rss',
    lat: 48.1912,
    lon: 17.0521,
  },
  {
    slug: 'vajnory',
    borough: 'Vajnory',
    office: 'Miestny úrad Bratislava-Vajnory',
    url: 'https://www.vajnory.sk/rss.xml',
    lat: 48.2056,
    lon: 17.2075,
  },
];

/**
 * Strictly exclude Slovak administrative mail-deposit & personal-residency notices
 * ("úradná tabuľa" registered-letter / permanent-residence cancellation notices naming private individuals)
 * as well as bare uninformative document stubs ("Rozhodnutie").
 */
export const PERSONAL_NOTICE_RE =
  /uložení\s+(?:listov\w+\s+|doporučen\w+\s+)?(?:zásiel\w+|písomnost\w*)|doručen(?:í|ie)\s+písomnost|zrušen(?:í|ie)\s+záznamu\s+trvalého\s+pobytu|neznámym\s+pobytom|dedičsk\w+\s+konan|opatrovníc\w+|^rozhodnutie$|^oznámenie$/i;

export type CivicCategory = 'council' | 'environment' | 'planning' | 'services' | 'culture' | 'announcement';

export function classifyCivicNotice(title: string): { kind: EventKind; category: CivicCategory } {
  if (/\b(?:trh|trhy|burz[au]|jarmok|blšák)\b/i.test(title)) {
    return { kind: 'market', category: 'culture' };
  }
  if (/zastupiteľstv|komisi[ae]|rokovan\w+\s+miestne|rozpočt|rozpočet|starost/i.test(title)) {
    return { kind: 'community', category: 'council' };
  }
  if (/výrub|drevín|strom|zeleň|životn\w+\s+prostred|odpad|zber\w+\s+dvor|čisten|kompost/i.test(title)) {
    return { kind: 'community', category: 'environment' };
  }
  if (/stavebn|územn\w+\s+(?:konan|plán)|kolaud|dostavb|rekonštrukci|uzávierk|parkovan/i.test(title)) {
    return { kind: 'community', category: 'planning' };
  }
  if (/otváracie\s+hodiny|prevádzk|úradn\w+\s+hodin|matersk\w+\s+škol|zápis\s+do/i.test(title)) {
    return { kind: 'community', category: 'services' };
  }
  if (/kino|koncert|výstav|divadl|festival|pozývame|podujat|kapustnic|vianočn|šport/i.test(title)) {
    return { kind: 'community', category: 'culture' };
  }
  return { kind: 'community', category: 'announcement' };
}

const MAX_PER_BOROUGH = 8;
const MAX_TOTAL_EVENTS = 36;
const FEED_TIMEOUT_MS = 10_000;
const RSS_HEADERS = { accept: 'application/rss+xml, application/xml, text/xml, */*' };

/** Strip internal municipal filing prefixes such as "7090/2026/SÚ/Sz-upov. " before display. */
function cleanMunicipalTitle(raw: string): string {
  return raw.replace(/^\d{2,6}\/\d{4}\/[\p{L}\p{N}./-]+\s+/u, '').trim();
}

export function parseBoroughCivicFeed(
  xml: string,
  feed: BoroughFeed,
  now = Date.now(),
  days = 14,
): CityEvent[] {
  if (!inBounds(feed.lat, feed.lon)) return [];
  const items = xmlAll(xml, 'item');
  const entries = items.length ? items : xmlAll(xml, 'entry');
  const out: CityEvent[] = [];
  const seen = new Set<string>();

  for (const { inner: x } of entries) {
    const rawTitle = cleanMunicipalTitle(plain(decodeXmlEntities(xmlText(x, 'title')), 160));
    if (!rawTitle || rawTitle.length < 8) continue;
    if (PERSONAL_NOTICE_RE.test(rawTitle) || SKIP.test(rawTitle)) continue;

    const title = redact(rawTitle);
    const link = canonicalNewsUrl(x);
    if (!link) continue;

    const t =
      ts(xmlText(x, 'pubDate') || xmlText(x, 'dc:date') || xmlText(x, 'published') || xmlText(x, 'updated')) ??
      undefined;
    if (!t) continue;
    if (now - t > days * 86400e3 || t > now + 3600e3) continue;

    const normKey = title.toLowerCase();
    if (seen.has(normKey) || seen.has(link)) continue;
    seen.add(normKey);
    seen.add(link);

    const { kind, category } = classifyCivicNotice(title);
    const slugTail = link
      .replace(/^https?:\/\/[^/]+\//, '')
      .replace(/[?#].*/, '')
      .replace(/[^a-zA-Z0-9/_-]/g, '')
      .slice(-64);

    out.push({
      id: `bratislava-borough-civic:${feed.slug}:${slugTail || t}`,
      kind,
      source: 'bratislava-borough-civic',
      title,
      detail: `${feed.office} (${feed.borough})`,
      lat: feed.lat,
      lon: feed.lon,
      place: feed.borough,
      t,
      severity: 0,
      basis: 'observed',
      url: link,
      expires: t + (days + 1) * 86400e3,
      props: {
        borough: feed.borough,
        office: feed.office,
        civicCategory: category,
      },
    });
  }

  return out.sort((a, b) => b.t - a.t).slice(0, MAX_PER_BOROUGH);
}

export default defineAdapter({
  id: 'bratislava-borough-civic',
  intervalMs: 30 * 60e3,
  staleAfterMs: 3 * 3600e3,
  async poll(ctx) {
    const now = Date.now();
    const settled = await Promise.allSettled(
      BOROUGH_FEEDS.map((feed) =>
        ctx.text(feed.url, { timeoutMs: FEED_TIMEOUT_MS, headers: RSS_HEADERS }).then((xml) =>
          parseBoroughCivicFeed(xml, feed, now),
        ),
      ),
    );

    const combined: CityEvent[] = [];
    let succeeded = 0;
    for (const res of settled) {
      if (res.status === 'fulfilled') {
        succeeded++;
        combined.push(...res.value);
      }
    }
    if (succeeded === 0) throw new Error('no Bratislava borough civic feeds reachable');

    combined.sort((a, b) => b.t - a.t);
    ctx.setEvents(combined.slice(0, MAX_TOTAL_EVENTS));
  },
});
