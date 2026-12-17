import { defineAdapter, plain, ts, xmlAll, xmlText, type AdapterContext } from '../../../../server/src/core/adapter.ts';
import { inBounds, type CityEvent } from '../../../../shared/model.ts';

/**
 * Bratislava & Slovakia news headlines from publishers' public RSS feeds: headline and link only.
 * Unambiguous single-borough or single-landmark headlines are geo-tagged onto the Bratislava map;
 * broader city-wide and national stories appear in the activity feed and community layer list.
 */
export const FEEDS: [id: string, url: string, who: string, min: number][] = [
  ['spectator-sk', 'https://spectator.sme.sk/rss', 'The Slovak Spectator', 30],
  ['dennikn-sk', 'https://dennikn.sk/feed/', 'Denník N', 30],
  ['teraz-sk', 'https://www.teraz.sk/rss/slovensko.rss', 'TASR / Teraz.sk', 30],
  ['aktuality-sk', 'https://www.aktuality.sk/rss/', 'Aktuality.sk', 30],
];

/** Filter out violent crime, private tragedies, obituaries and betting/sponsored content (EN + SK). */
export const SKIP = /murder|homicide|shot|shooting|stab|assault|killed|suicide|overdose|arrest|obituar|vražd|zavražd|zastrel|dobodal|samovraž|úmrt|zomrel|tragick|nehod[auy]\s+si\s+vyžiadal|smrteľn|políci[ae]\s+obvinil|zatkli|páchateľ/i;
export const PAID = /^(sponsored|betting|partner content|paid post|advertorial|komerčný|pr článok|inzercia|reklama)$/i;
const AD = /sportsbook|bonus code|promo code|stávk|kurzy|kasíno/i;

const TRACKING_PARAMS = /^(?:utm_\w+|fbclid|gclid|yclid|mc_[ce]id|ref|AT)$/i;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bdquo: '„',
  hellip: '…',
  euro: '€',
};

/** Unwrap CDATA sections and decode hex, decimal, and named XML/HTML character entities in a single pass. */
export function decodeXmlEntities(raw: unknown): string {
  const s = String(raw ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  return s.replace(/&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|([a-zA-Z]{2,8}));/g, (full, hex, dec, named) => {
    if (hex) {
      const cp = parseInt(hex, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    if (dec) {
      const cp = parseInt(dec, 10);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    const mapped = named ? NAMED_ENTITIES[named.toLowerCase()] : undefined;
    return mapped ?? full;
  });
}

/** Extract and canonicalize an RSS/Atom item URL, stripping tracking query parameters. */
export function canonicalNewsUrl(itemXml: string): string {
  let raw = decodeXmlEntities(xmlText(itemXml, 'link')).trim();
  if (!raw) {
    const atomLink = xmlAll(itemXml, 'link').find((l) => /^https?:\/\//i.test(l.attrs.href ?? ''));
    if (atomLink?.attrs.href) raw = decodeXmlEntities(atomLink.attrs.href).trim();
  }
  if (!raw) {
    const guid = decodeXmlEntities(xmlText(itemXml, 'guid')).trim();
    if (/^https?:\/\//i.test(guid)) raw = guid;
  }
  if (!/^https?:\/\//i.test(raw)) return '';
  try {
    const u = new URL(raw);
    for (const k of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.test(k)) u.searchParams.delete(k);
    }
    u.hash = '';
    return u.toString();
  } catch {
    return raw;
  }
}

export interface GeoPlace {
  place: string;
  lat: number;
  lon: number;
}

interface GazetteerEntry extends GeoPlace {
  re: RegExp;
}

/**
 * Unicode-aware word boundary wrapper: JS `\b` only recognizes ASCII `[A-Za-z0-9_]`, which breaks
 * on Slovak leading/trailing diacritics (`Čunovo`, `Železná`, `Lamač`) and splits inside `Lamač|ská`.
 */
const wb = (pattern: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}])(?:${pattern})(?![\\p{L}\\p{N}])`, 'u');
const DNV_PATTERN = 'Devínsk(?:a|á|ej|u|ú|ou)\\s+Nov(?:á|ej|ú|ou)\\s+(?:Ves|Vsi|Vsou)';
const DNV_SCRUB_RE = new RegExp(`(?<![\\p{L}\\p{N}])(?:${DNV_PATTERN})(?![\\p{L}\\p{N}])`, 'gu');

/** Unmistakable Bratislava landmarks (case-sensitive proper-noun patterns with Unicode letter boundaries). */
const LANDMARKS: readonly GazetteerEntry[] = [
  { place: 'Bratislava Castle', lat: 48.1421, lon: 17.1002, re: wb('(?:Bratislava\\s+Castle|Bratislavsk(?:ý|ého|om|ému)\\s+hrad[eu]?)') },
  { place: 'Devín Castle', lat: 48.1739, lon: 16.9781, re: wb('(?:Devín\\s+Castle|[Hh]rad(?:e|om|u)?\\s+Devín)') },
  { place: 'Most SNP', lat: 48.1386, lon: 17.1046, re: wb('Most(?:e|om|a)?\\s+SNP') },
  { place: 'Most Apollo', lat: 48.1394, lon: 17.1286, re: wb('(?:Most(?:e|om|a)?\\s+Apollo|Apollo\\s+Bridge)') },
  { place: 'Starý most', lat: 48.1383, lon: 17.1147, re: wb('Star(?:ý|ého|om|ému)\\s+most[eu]?') },
  { place: 'Eurovea', lat: 48.1404, lon: 17.1235, re: wb('Eurove[aiouy]') },
  { place: 'Kamzík', lat: 48.1825, lon: 17.0948, re: wb('Kamzík(?:u|om)?') },
  { place: 'Slavín', lat: 48.1539, lon: 17.0997, re: wb('Slavín(?:e|om|a)?') },
  { place: 'Hlavná stanica', lat: 48.1583, lon: 17.1066, re: wb('(?:Hlavn(?:á|ej|ú)\\s+stanic[aeiu]|Bratislava\\s+Main\\s+Station)') },
  { place: 'M. R. Štefánik Airport', lat: 48.1702, lon: 17.2127, re: wb('(?:[Ll]etisk[ao]\\s+M\\.\\s*R\\.\\s*Štefánika|M\\.\\s*R\\.\\s*Štefánik\\s+Airport|Bratislava\\s+Airport)') },
  { place: 'Tehelné pole', lat: 48.1636, lon: 17.1367, re: wb('Teheln(?:é|ého|om)\\s+pol[ei]') },
  { place: 'Sad Janka Kráľa', lat: 48.1355, lon: 17.1172, re: wb('Sad(?:e|u|om)?\\s+Janka\\s+Kráľa') },
  { place: 'Zlaté piesky', lat: 48.1841, lon: 17.1872, re: wb('Zlat(?:é|ých|ým)\\s+piesk(?:y|och|om)') },
  { place: 'Železná studnička', lat: 48.1903, lon: 17.0817, re: wb('Železn(?:á|ej|ú)\\s+studničk[aeyu]') },
  { place: 'Danubiana', lat: 48.0343, lon: 17.2325, re: wb('Danubian[aeyu]') },
  { place: 'Incheba', lat: 48.1337, lon: 17.0998, re: wb('Incheb[aeyu]') },
];

/** All 17 Bratislava municipal boroughs with Slovak nominative/genitive/dative/accusative/locative/instrumental declensions. */
const BOROUGHS: readonly GazetteerEntry[] = [
  { place: 'Devínska Nová Ves', lat: 48.2089, lon: 16.9731, re: wb(DNV_PATTERN) },
  { place: 'Podunajské Biskupice', lat: 48.1282, lon: 17.2153, re: wb('Podunajsk(?:é|ých|ým|ými)\\s+Biskup(?:ice|íc|iciach|iciam|icami)') },
  { place: 'Staré Mesto', lat: 48.1438, lon: 17.1082, re: wb('(?:Star(?:é|ého|om|ému|ým)\\s+Mest(?:o|a|e|u|om)|Old\\s+Town\\s+Bratislava)') },
  { place: 'Nové Mesto', lat: 48.1681, lon: 17.1349, re: wb('Nov(?:é|ého|om|ému|ým)\\s+Mest(?:o|a|e|u|om)') },
  { place: 'Karlova Ves', lat: 48.157, lon: 17.055, re: wb('Karlov(?:a|ej|u|ou)\\s+(?:Ves|Vsi|Vsou)') },
  { place: 'Petržalka', lat: 48.117, lon: 17.108, re: wb('Petržalk(?:a|e|y|u|ou)') },
  { place: 'Ružinov', lat: 48.153, lon: 17.155, re: wb('Ružinov(?:a|e|om)?') },
  { place: 'Dúbravka', lat: 48.1856, lon: 17.0372, re: wb('Dúbravk(?:a|e|y|u|ou)') },
  { place: 'Lamač', lat: 48.1912, lon: 17.0521, re: wb('Lamač(?:a|i|om)?') },
  { place: 'Devín', lat: 48.1738, lon: 16.9832, re: wb('Devín(?:a|e|om)?') },
  { place: 'Rača', lat: 48.206, lon: 17.154, re: wb('Rač(?:a|i|e|u|ou)') },
  { place: 'Vajnory', lat: 48.2056, lon: 17.2075, re: wb('Vajnor(?:y|och|om|mi)') },
  { place: 'Vrakuňa', lat: 48.1444, lon: 17.2141, re: wb('(?:Vrakuň(?:a|u|ou)|Vrakun(?:i|e))') },
  { place: 'Jarovce', lat: 48.0653, lon: 17.1121, re: wb('Jarov(?:ce|ciach|iec|ciam)') },
  { place: 'Rusovce', lat: 48.0535, lon: 17.1525, re: wb('Rusov(?:ce|ciach|iec|ciam)') },
  { place: 'Čunovo', lat: 48.0308, lon: 17.2194, re: wb('Čunov(?:o|a|e|om)') },
  { place: 'Záhorská Bystrica', lat: 48.2345, lon: 17.0398, re: wb('Záhorsk(?:á|ej|ú|ou)\\s+Bystric(?:a|e|i|u|ou)') },
];

/**
 * Conservatively geo-tag a Bratislava headline ONLY when it refers to one unambiguous landmark or borough.
 * Multi-place comparisons ("spojí Petržalku a Ružinov") and generic national stories return undefined.
 */
export function geoTagBratislavaHeadline(title: string): GeoPlace | undefined {
  const landmarkHits = LANDMARKS.filter((g) => g.re.test(title));
  if (landmarkHits.length === 1) {
    const hit = landmarkHits[0];
    return inBounds(hit.lat, hit.lon) ? { place: hit.place, lat: hit.lat, lon: hit.lon } : undefined;
  }
  if (landmarkHits.length > 1) return undefined;

  // Strip 'Devínska Nová Ves' before checking 'Devín' so the compound name doesn't double-count
  const scrubbed = title.replace(DNV_SCRUB_RE, ' __DNV__ ');
  const boroughHits = BOROUGHS.filter((g) =>
    g.place === 'Devínska Nová Ves' ? scrubbed.includes('__DNV__') : g.re.test(scrubbed),
  );
  if (boroughHits.length === 1) {
    const hit = boroughHits[0];
    return inBounds(hit.lat, hit.lon) ? { place: hit.place, lat: hit.lat, lon: hit.lon } : undefined;
  }
  return undefined;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'after', 'new', 'will',
  'ako', 'ale', 'ani', 'aby', 'bola', 'boli', 'bolo', 'bude', 'budú', 'kde', 'keď', 'ktorá',
  'ktoré', 'ktorý', 'ktorí', 'medzi', 'môže', 'nad', 'než', 'pod', 'pre', 'pri', 'pred', 'proti',
  'roku', 'slovensko', 'slovensku', 'slovenska', 'bratislava', 'bratislave', 'bratislavy', 'viac',
]);

function titleTokens(title: string): string[] {
  const clean = title
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/^(?:foto|video|online|mimoriadne|aktualizovane|tasr|breaking)\s*[:\-–—]\s*/g, '')
    .replace(/[^a-z0-9\s]/g, ' ');
  const out: string[] = [];
  for (const tok of clean.split(/\s+/)) {
    if (tok.length >= 3 && !STOP_WORDS.has(tok)) out.push(tok);
  }
  return [...new Set(out)];
}

function jaccard(a: readonly string[], b: readonly string[]): number {
  if (!a.length || !b.length) return 0;
  const setB = new Set(b);
  let inter = 0;
  for (const x of a) if (setB.has(x)) inter++;
  return inter / (a.length + b.length - inter);
}

/** Deduplicate identical or wire-syndicated stories across outlets within a 12-hour window. */
export function dedupeNewsAcrossOutlets(events: CityEvent[]): CityEvent[] {
  const sorted = [...events].sort((a, b) => a.t - b.t);
  const accepted: { ev: CityEvent; toks: string[]; exact: string }[] = [];

  for (const ev of sorted) {
    const exact = ev.title
      .normalize('NFD')
      .replace(/\p{Diacritic}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    const toks = titleTokens(ev.title);
    const dup = accepted.find((prev) => {
      if (prev.ev.url && ev.url && prev.ev.url === ev.url) return true;
      if (prev.exact === exact) return true;
      if (Math.abs(prev.ev.t - ev.t) > 12 * 3600e3) return false;
      return toks.length >= 4 && prev.toks.length >= 4 && jaccard(prev.toks, toks) >= 0.78;
    });
    if (dup) continue;
    accepted.push({ ev, toks, exact });
  }
  return accepted.map((x) => x.ev).sort((a, b) => b.t - a.t);
}

/** RSS items as headline events, newest first. */
export function parseNews(xml: string, id: string, who: string, now = Date.now(), days = 2): CityEvent[] {
  const out: CityEvent[] = [];
  const seenIds = new Set<string>();
  for (const { inner: x } of xmlAll(xml, 'item')) {
    const t = ts(xmlText(x, 'pubDate') || xmlText(x, 'dc:date') || xmlText(x, 'published'));
    const title = plain(decodeXmlEntities(xmlText(x, 'title')), 140);
    const link = canonicalNewsUrl(x);
    const cats = xmlAll(x, 'category').map((c) => plain(decodeXmlEntities(c.inner), 60));
    if (!t || !title || !link || SKIP.test(title) || AD.test(title) || cats.some((c) => PAID.test(c))) continue;
    if (now - t > days * 86400e3 || t > now + 3600e3) continue;

    const evId = `${id}:${link.replace(/^https?:\/\/[^/]+\//, '').replace(/[?#].*/, '').slice(-80)}`;
    if (seenIds.has(evId)) continue;
    seenIds.add(evId);

    const geo = geoTagBratislavaHeadline(title);
    out.push({
      id: evId,
      kind: 'news',
      source: id,
      title,
      detail: who,
      ...(geo ? { lat: geo.lat, lon: geo.lon, place: geo.place } : {}),
      t,
      severity: 0,
      basis: 'observed',
      url: link,
      expires: t + (days + 1) * 86400e3,
      props: geo ? { geoTagged: true } : {},
    });
  }
  return out.sort((a, b) => b.t - a.t);
}

// ---- Coalesced parallel batch fetcher (bounded strictly to the 4 FEEDS ids) ------------------

const BATCH_COALESCE_MS = 10 * 60e3;
const FEED_TIMEOUT_MS = 10_000;
const RSS_HEADERS = { accept: 'application/rss+xml, application/xml, text/xml, */*' };

interface BatchResult {
  at: number;
  byFeed: Map<string, CityEvent[]>;
  errors: Map<string, Error>;
}

let cachedBatch: BatchResult | undefined;
let inflightBatch: Promise<BatchResult> | undefined;

export function resetNewsBatchCache(): void {
  cachedBatch = undefined;
  inflightBatch = undefined;
}

/**
 * Fetch all 4 Bratislava RSS feeds concurrently via Promise.allSettled so one slow or failing
 * publisher cannot stall the others, then cross-deduplicate syndicated stories across outlets.
 */
export async function pollNewsBatch(
  fetchText: (url: string, opts?: { timeoutMs?: number; headers?: Record<string, string> }) => Promise<string>,
  now = Date.now(),
): Promise<BatchResult> {
  if (cachedBatch && now - cachedBatch.at < BATCH_COALESCE_MS) return cachedBatch;
  if (inflightBatch) return inflightBatch;

  inflightBatch = (async () => {
    const settled = await Promise.allSettled(
      FEEDS.map(([id, url, who]) =>
        fetchText(url, { timeoutMs: FEED_TIMEOUT_MS, headers: RSS_HEADERS }).then((xml) => ({
          id,
          events: parseNews(xml, id, who, now),
        })),
      ),
    );

    const rawAll: CityEvent[] = [];
    const errors = new Map<string, Error>();
    const succeededIds = new Set<string>();

    for (let i = 0; i < FEEDS.length; i++) {
      const [id] = FEEDS[i];
      const res = settled[i];
      if (res.status === 'fulfilled') {
        succeededIds.add(id);
        rawAll.push(...res.value.events);
      } else {
        errors.set(id, res.reason instanceof Error ? res.reason : new Error(String(res.reason)));
      }
    }

    const deduped = dedupeNewsAcrossOutlets(rawAll);
    const byFeed = new Map<string, CityEvent[]>();
    for (const id of succeededIds) byFeed.set(id, []);
    for (const ev of deduped) {
      const bucket = byFeed.get(ev.source);
      if (bucket && bucket.length < 25) bucket.push(ev);
    }

    const batch: BatchResult = { at: now, byFeed, errors };
    if (succeededIds.size > 0) cachedBatch = batch;
    return batch;
  })().finally(() => {
    inflightBatch = undefined;
  });

  return inflightBatch;
}

export default FEEDS.map(([id, url, who, min]) =>
  defineAdapter({
    id,
    intervalMs: min * 60e3,
    staleAfterMs: 3 * 3600e3,
    async poll(ctx: AdapterContext) {
      const batch = await pollNewsBatch((u, o) => ctx.text(u, o));
      const events = batch.byFeed.get(id);
      if (events) {
        ctx.setEvents(events);
        return;
      }
      // If this outlet failed during the shared batch, retry it directly on its own runner so health/backoff stay accurate
      const xml = await ctx.text(url, { timeoutMs: FEED_TIMEOUT_MS, headers: RSS_HEADERS });
      ctx.setEvents(parseNews(xml, id, who).slice(0, 25));
    },
  }),
);
