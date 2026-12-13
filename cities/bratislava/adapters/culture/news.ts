import { defineAdapter, plain, ts, xmlAll, xmlText, type AdapterContext } from '../../../../server/src/core/adapter.ts';
import type { CityEvent } from '../../../../shared/model.ts';

/**
 * Bratislava & Slovakia news headlines from publishers' public RSS feeds: headline and link only.
 * They carry no coordinates, so they appear in the city activity feed and the community layer list.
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

/** RSS items as headline events, newest first. */
export function parseNews(xml: string, id: string, who: string, now = Date.now(), days = 2): CityEvent[] {
  const out: CityEvent[] = [];
  for (const { inner: x } of xmlAll(xml, 'item')) {
    const t = ts(xmlText(x, 'pubDate'));
    const title = plain(plain(xmlText(x, 'title')), 140);
    const link = xmlText(x, 'link').trim();
    const cats = xmlAll(x, 'category').map((c) => plain(c.inner.replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1'), 60));
    if (!t || !title || !/^https?:\/\//.test(link) || SKIP.test(title) || AD.test(title) || cats.some((c) => PAID.test(c))) continue;
    if (now - t > days * 86400e3 || t > now + 3600e3) continue;
    out.push({
      id: `${id}:${link.replace(/^https?:\/\/[^/]+\//, '').replace(/[?#].*/, '').slice(-80)}`,
      kind: 'news',
      source: id,
      title,
      detail: who,
      t,
      severity: 0,
      basis: 'observed',
      url: link,
      expires: t + (days + 1) * 86400e3,
      props: {},
    });
  }
  return out.sort((a, b) => b.t - a.t);
}

export default FEEDS.map(([id, url, who, min]) => defineAdapter({
  id,
  intervalMs: min * 60e3,
  async poll(ctx: AdapterContext) {
    ctx.setEvents(parseNews(await ctx.text(url), id, who).slice(0, 25));
  },
}));
