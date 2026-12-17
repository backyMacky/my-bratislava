import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CITY_DIR, ROOT, loadAdapters } from '../../../server/src/core/load.ts';
import { CITY } from '../../../shared/city.ts';
import { inBounds, type SourceRecord } from '../../../shared/model.ts';
import { LAYERS, layerOfEntity, layerOfEvent } from '../../../web/src/live/layers.ts';
import { parseStations } from '../adapters/transit/slovnaft-bajk.ts';
import { parseDanubeStations, parsePegelDate } from '../adapters/env/danube.ts';
import { parseMeteoalarm } from '../adapters/env/alerts.ts';
import { parseNews } from '../adapters/culture/news.ts';
import { resetStandingLines, RULES } from '../rules.ts';
import type { Entity } from '../../../shared/model.ts';
import type { Ctx } from '../../../server/src/intel/engine.ts';

describe('bratislava adapters', () => {
  it('parses Slovnaft BAjk stations inside bounds and skips out-of-bounds rows', () => {
    const out = parseStations([
      {
        id: 'abc',
        name: 'Hlavné námestie',
        latitude: 48.1434,
        longitude: 17.1082,
        timestamp: '2026-12-13T12:52:39.624925+00:00Z',
        free_bikes: 5,
        empty_slots: 7,
        extra: { uid: '12', ebikes: 2, online: true },
      },
      {
        id: 'far',
        name: 'Košice',
        latitude: 48.7164,
        longitude: 21.2611,
        free_bikes: 3,
        empty_slots: 5,
      },
    ], 1797166400000);
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe('slovnaft-bajk:12');
    expect(out[0].props.bikes).toBe(5);
    expect(out[0].props.ebikes).toBe(2);
    expect(out[0].props.docks).toBe(7);
    expect(out[0].props.capacity).toBe(12);
    expect(out[0].t).toBe(Date.parse('2026-12-13T12:52:39.624925Z'));
  });

  it('parses Pegelalarm Danube gauges and timestamps', () => {
    expect(parsePegelDate('13.12.2026T12:30:00+0000')).toBe(Date.UTC(2026, 11, 13, 12, 30, 0));
    const { entities, main } = parseDanubeStations([
      {
        commonid: '5140-sk',
        name: 'Dunaj (Danube) / Bratislava / sk',
        latitude: 48.13971,
        longitude: 17.10819,
        positionKm: 1868.8,
        defaultWarnValueCm: 650,
        defaultAlarmValueCm: 750,
        style: { state: 'falling' },
        dataProviderName: 'Slovakia Ministry of Environment',
        data: [{ type: 'height in cm', value: 334, sourceDate: '13.12.2026T12:30:00+0000' }],
      },
    ]);
    expect(entities).toHaveLength(1);
    expect(entities[0].label).toBe('Danube at Bratislava');
    expect(entities[0].props.status).toBe('334 cm (falling)');
    expect(main?.stageCm).toBe(334);
    expect(main?.stageM).toBe(3.34);
    expect(main?.trend).toBe('falling');
  });

  it('filters Meteoalarm Slovakia warnings to Bratislava Region', () => {
    const now = Date.UTC(2026, 11, 13, 13, 0, 0);
    const xml = `<feed>
      <entry>
        <id>urn:oid:1</id>
        <cap:status>Actual</cap:status>
        <cap:message_type>Alert</cap:message_type>
        <cap:areaDesc>Bratislava</cap:areaDesc>
        <cap:geocode><valueName>EMMA_ID</valueName><value>SK101</value></cap:geocode>
        <cap:event>Moderate wind warning</cap:event>
        <cap:severity>Moderate</cap:severity>
        <cap:urgency>Expected</cap:urgency>
        <cap:certainty>Likely</cap:certainty>
        <cap:sent>2026-12-13T10:00:00+00:00</cap:sent>
        <cap:expires>2026-12-14T06:00:00+00:00</cap:expires>
      </entry>
      <entry>
        <id>urn:oid:2</id>
        <cap:status>Actual</cap:status>
        <cap:message_type>Alert</cap:message_type>
        <cap:areaDesc>Námestovo</cap:areaDesc>
        <cap:geocode><valueName>EMMA_ID</valueName><value>SK507</value></cap:geocode>
        <cap:event>Moderate wind on mountains warning</cap:event>
        <cap:severity>Moderate</cap:severity>
        <cap:sent>2026-12-13T10:00:00+00:00</cap:sent>
        <cap:expires>2026-12-14T06:00:00+00:00</cap:expires>
      </entry>
    </feed>`;
    const ev = parseMeteoalarm(xml, now);
    expect(ev).toHaveLength(1);
    expect(ev[0].title).toBe('Moderate wind warning (Bratislava)');
    expect(ev[0].severity).toBe(1);
  });

  it('filters violent crime and sponsored items from Bratislava RSS news', () => {
    const now = Date.UTC(2026, 11, 13, 13, 0, 0);
    const xml = `<rss><channel>
      <item><title>New tram extension opens in Petržalka</title><link>https://spectator.sme.sk/c/1</link><pubDate>Sun, 13 Dec 2026 11:00:00 GMT</pubDate></item>
      <item><title>Police investigate fatal shooting overnight</title><link>https://spectator.sme.sk/c/2</link><pubDate>Sun, 13 Dec 2026 11:00:00 GMT</pubDate></item>
      <item><title>Best bonus code for sportsbook</title><link>https://spectator.sme.sk/c/3</link><pubDate>Sun, 13 Dec 2026 11:00:00 GMT</pubDate></item>
    </channel></rss>`;
    const ev = parseNews(xml, 'spectator-sk', 'The Slovak Spectator', now);
    expect(ev).toHaveLength(1);
    expect(ev[0].title).toContain('Petržalka');
  });
});

describe('bratislava rules', () => {
  it('emits Danube river stage and flood alerts', () => {
    resetStandingLines();
    const emitted: any[] = [];
    const mkCtx = (stageCm: number): Ctx => ({
      now: 1797166400000,
      entities: () => [] as Entity[],
      events: () => [],
      env: (k: string) => (k === 'river' ? { stageCm, trend: 'rising', warnCm: 650, alarmCm: 750 } : undefined),
      emit: (o: any) => emitted.push(o),
      baseline: () => undefined,
    } as unknown as Ctx);

    const rule = RULES.find((r) => r.id === 'danube')!;
    rule.run(mkCtx(340));
    expect(emitted).toHaveLength(1);
    expect(emitted[0].text).toContain('340 cm');

    rule.run(mkCtx(680));
    expect(emitted).toHaveLength(2);
    expect(emitted[1].text).toContain('1st degree flood level');
  });
});

describe('bratislava registry', async () => {
  const reg = JSON.parse(readFileSync(join(CITY_DIR, 'registry/sources.json'), 'utf8')) as SourceRecord[];
  const byId = new Map(reg.map((r) => [r.id, r]));
  const adapters = await loadAdapters();
  const local = adapters.filter((a) => byId.get(a.id)?.adapter?.startsWith('cities/bratislava/'));

  it('gives every Bratislava feed file a zero-key, integrated registry record that points at a real adapter', () => {
    for (const r of reg.filter((x) => x.adapter)) {
      expect(existsSync(join(ROOT, r.adapter!.split(/[\s,]/)[0])), `${r.id}: ${r.adapter}`).toBe(true);
      expect(r.auth, r.id).toBe('none');
      expect(r.status, r.id).toBe('integrated');
      expect(r.tested?.result, r.id).toMatch(/HTTP 200/);
    }
  });

  it('registers the Bratislava data sources added by the improvement loops', () => {
    for (const id of [
      'bratislava-danube-discharge',
      'bratislava-microclimate',
      'bratislava-borough-civic',
      'ba-nextbike',
      'ba-mobility-counters',
      'ba-street-works',
      'ba-cultural-events',
    ]) {
      expect(byId.has(id), id).toBe(true);
      expect(adapters.some((a) => a.id === id), id).toBe(true);
    }
    expect(local.length).toBeGreaterThanOrEqual(16);
  });

  it('excludes all three Bratislava bikeshare feeds from history and exposes layers for new mobility and culture feeds', () => {
    expect(CITY.noHistory).toEqual(expect.arrayContaining(['slovnaft-bajk', 'whitebikes', 'ba-nextbike']));
    for (const layerId of ['bikes', 'counters', 'ev', 'construction', 'sports', 'stage', 'culture', 'community']) {
      expect(LAYERS.some((l) => l.id === layerId), layerId).toBe(true);
    }
    expect(layerOfEntity({ kind: 'sensor', source: 'ba-mobility-counters' } as Entity)?.id).toBe('counters');
    expect(layerOfEntity({ kind: 'ev', source: 'ba-street-works' } as Entity)?.id).toBe('ev');
    expect(layerOfEvent({ kind: 'public-works', source: 'ba-street-works' } as any)?.id).toBe('construction');
    expect(layerOfEvent({ kind: 'concert', source: 'ba-cultural-events' } as any)?.id).toBe('stage');
    expect(layerOfEvent({ kind: 'museum', source: 'ba-cultural-events' } as any)?.id).toBe('culture');
  });

  it('keeps every Bratislava adapter polling no faster than every 4 s', () => {
    for (const a of local) expect(a.intervalMs, a.id).toBeGreaterThanOrEqual(4000);
  });

  it('keeps the city centre inside the bounds that every local feed clips to', () => {
    expect(inBounds(48.1438, 17.1082)).toBe(true);
    expect(inBounds(48.7164, 21.2611)).toBe(false);
  });
});
