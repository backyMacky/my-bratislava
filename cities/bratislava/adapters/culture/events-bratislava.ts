import { defineAdapter, plain, ts } from '../../../../server/src/core/adapter.ts';
import { matchVenue } from '../../../../server/src/adapters/culture/_venues.ts';
import { inBounds, type CityEvent, type EventKind } from '../../../../shared/model.ts';

const VISIT_BA_URL = 'https://www.visitbratislava.com/wp-json/wp/v2/events?per_page=30';
const BKIS_URL = 'https://www.bkis.sk/wp-json/wp/v2/aktualne-podujatia?per_page=25';

const HOUR = 3600e3;
const DAY = 86400e3;

const SKIP_NOISE = /private event|uzavretá spoločnosť|zrušené|cancelled|canceled|kasíno|sportsbook|bonus code/i;

export interface WpEventPost {
  id?: number | string;
  date_gmt?: string;
  date?: string;
  modified_gmt?: string;
  link?: string;
  status?: string;
  title?: { rendered?: string };
  excerpt?: { rendered?: string };
  content?: { rendered?: string };
  class_list?: string[];
}

function matchTextKind(folded: string): EventKind | undefined {
  if (/\b(dobry trh|trh|trhy|trznic\w*|market\w*|vianocne trhy|christmas market|swap|burza)\b/.test(folded)) return 'market';
  if (/\b(ehf|hokej\w*|futbal\w*|slovan|maraton\w*|marathon|zapas\w*|turnaj\w*|sport\w*)\b/.test(folded)) return 'sports';
  if (/\b(divadl\w*|divadeln\w*|theater|theatre|cinohr\w*|balet\w*|ballet|inscenaci\w*|komedi\w*|dpoh)\b/.test(folded)) return 'theater';
  if (/\b(exhibition\w*|vystav\w*|galeri\w*|gallery|muze\w*|museum|artworks|kurator\w*|sng|danubiana|kunsthalle|nedbalka)\b/.test(folded)) return 'museum';
  if (/\b(concert\w*|koncert\w*|filharmon\w*|philharmon\w*|symfon\w*|orchestr\w*|orchester|jazz\w*|opera|recital\w*|live music|zbor\w*|choir)\b/.test(folded)) return 'concert';
  if (/\b(festival\w*|slavnost\w*|karneval\w*|silvest\w*|new year)\b/.test(folded)) return 'festival';
  if (/\b(film\w*|kino|cinema|premietan\w*|screening\w*)\b/.test(folded)) return 'film';
  if (/\b(prednask\w*|diskusi\w*|lecture\w*|workshop\w*|kurz\w*|prechadzk\w*|guided tour\w*|sprievodc\w*)\b/.test(folded)) return 'lecture';
  return undefined;
}

/**
 * Classify bilingual (Slovak + English) cultural listing into normalized EventKind.
 * Checks explicit title keywords first (so 'Zimný Dobrý trh' wins as 'market' even if tagged with a concert sub-category),
 * then taxonomy class_list, then the body snippet.
 */
export function classifyBratislavaEvent(title: string, detail: string, classes: string[] = []): EventKind {
  const fromTitle = matchTextKind(titleDedupKey(title));
  if (fromTitle) return fromTitle;

  const cls = classes.join(' ').toLowerCase();
  if (/events_category-sport/.test(cls)) return 'sports';
  if (/events_category-exhibition/.test(cls)) return 'museum';
  if (/events_category-concert/.test(cls)) return 'concert';
  if (/events_category-festival/.test(cls)) return 'festival';

  return matchTextKind(titleDedupKey(detail)) ?? 'community';
}

/** Normalize title into an ASCII comparison key for cross-feed deduplication (Visit Bratislava vs BKIS). */
export function titleDedupKey(title: string): string {
  return title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Parse WordPress REST v2 cultural event posts from Visit Bratislava and BKIS,
 * snapping recognized venue mentions to curated Bratislava coordinates.
 */
export function parseBratislavaCulturalEvents(
  batches: { provider: string; tag: string; posts: WpEventPost[] }[],
  venueMatcher: (text: string | undefined | null, city?: string) => { key: string; name: string; lat: number; lon: number } | undefined = matchVenue,
  now = Date.now(),
  maxAgeDays = 35,
): CityEvent[] {
  const out: CityEvent[] = [];
  const seenTitles = new Set<string>();

  for (const { provider, tag, posts } of batches) {
    for (const p of posts ?? []) {
      if (!p || (p.status && p.status !== 'publish')) continue;
      // Double-pass plain() decodes nested WordPress HTML entities (e.g. &#8211;, &#8220;)
      const title = plain(plain(p.title?.rendered, 140), 120);
      const rawBody = p.excerpt?.rendered || p.content?.rendered || '';
      const snippet = plain(plain(rawBody, 260), 180);
      const link = typeof p.link === 'string' ? p.link.trim() : '';
      if (!title || !/^https?:\/\//.test(link) || SKIP_NOISE.test(title)) continue;

      const rawTime = p.date_gmt || p.date || p.modified_gmt;
      const pubTs = ts(rawTime ? (rawTime.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(rawTime) ? rawTime : rawTime + 'Z') : undefined) ?? now;
      if (now - pubTs > maxAgeDays * DAY || pubTs > now + DAY) continue;

      const dedup = titleDedupKey(title);
      if (!dedup || seenTitles.has(dedup)) continue;
      seenTitles.add(dedup);

      const classes = Array.isArray(p.class_list) ? p.class_list : [];
      const kind = classifyBratislavaEvent(title, snippet, classes);

      // Match venue from title first (most specific), then from excerpt/content
      let matched = venueMatcher(title, 'bratislava') ?? (snippet ? venueMatcher(snippet, 'bratislava') : undefined);
      if (matched && !inBounds(matched.lat, matched.lon)) matched = undefined;

      out.push({
        id: `ba-cultural-events:${tag}-${String(p.id ?? dedup.slice(0, 32))}`,
        kind,
        source: 'ba-cultural-events',
        title,
        detail: snippet ? `${snippet} (${provider})` : provider,
        ...(matched ? { lat: matched.lat, lon: matched.lon, place: matched.name } : { place: 'Bratislava' }),
        t: pubTs,
        severity: kind === 'festival' || kind === 'sports' ? 1 : 0,
        basis: 'scheduled',
        url: link,
        expires: now + 3 * DAY,
        props: {
          provider,
          ...(matched ? { venue: matched.key } : {}),
        },
      });
    }
  }

  return out.sort((a, b) => b.t - a.t).slice(0, 40);
}

/**
 * Active Bratislava cultural exhibitions, concerts, theatre & festivals from municipal cultural boards:
 * Visit Bratislava (Bratislava Tourist Board) & BKIS (Bratislavské kultúrne a informačné stredisko).
 */
export default defineAdapter({
  id: 'ba-cultural-events',
  intervalMs: 2 * HOUR,
  staleAfterMs: 8 * HOUR,
  async poll(ctx) {
    const [vbaRes, bkisRes] = await Promise.allSettled([
      ctx.json<WpEventPost[]>(VISIT_BA_URL, { timeoutMs: 25e3 }),
      ctx.json<WpEventPost[]>(BKIS_URL, { timeoutMs: 25e3 }),
    ]);

    const batches: { provider: string; tag: string; posts: WpEventPost[] }[] = [];
    if (vbaRes.status === 'fulfilled' && Array.isArray(vbaRes.value)) {
      batches.push({ provider: 'Visit Bratislava', tag: 'vba', posts: vbaRes.value });
    }
    if (bkisRes.status === 'fulfilled' && Array.isArray(bkisRes.value)) {
      batches.push({ provider: 'BKIS Bratislava', tag: 'bkis', posts: bkisRes.value });
    }
    if (!batches.length) throw new Error('both Visit Bratislava and BKIS cultural event feeds failed');

    ctx.setEvents(parseBratislavaCulturalEvents(batches));
  },
});
